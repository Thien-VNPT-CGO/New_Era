/**
 * kiotviet.routes.js - Đồng bộ KiotViet → Haravan
 * Hỗ trợ đồng bộ: Tên, SKU, Giá bán, Giá vốn (Metafield), Hình ảnh, Tồn kho (location 3517900)
 * Webhook: Tự động đồng bộ real-time các biến thể cùng nhóm khi có thay đổi trên KiotViet
 */

const express = require('express');
const router = express.Router();
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const os = require('os');

// ========================= CONFIG =========================

// Hàm đọc tất cả retailer được cấu hình trong .env
function buildRetailerConfigs() {
    const retailers = [];

    // Retailer 1 (mặc định)
    if (process.env.KIOTVIET_CLIENT_ID && process.env.KIOTVIET_RETAILER) {
        retailers.push({
            id: process.env.KIOTVIET_RETAILER,
            label: process.env.KIOTVIET_RETAILER,
            clientId: process.env.KIOTVIET_CLIENT_ID,
            clientSecret: process.env.KIOTVIET_CLIENT_SECRET,
        });
    }

    // Retailer 2, 3, ... đọc tự động từ env KV2_*, KV3_*, ...
    for (let i = 2; i <= 9; i++) {
        const retailer = process.env[`KV${i}_RETAILER`];
        const clientId = process.env[`KV${i}_CLIENT_ID`];
        const clientSecret = process.env[`KV${i}_CLIENT_SECRET`];
        if (retailer && clientId && clientSecret) {
            retailers.push({ id: retailer, label: retailer, clientId, clientSecret });
        }
    }

    return retailers;
}

const ALL_RETAILERS = buildRetailerConfigs();
console.log(`✅ [KiotViet] Đã tải ${ALL_RETAILERS.length} retailer:`, ALL_RETAILERS.map(r => r.label).join(', '));

const HARAVAN_TOKEN    = process.env.HARAVAN_PRIVATE_TOKEN;
const HARAVAN_SHOP     = 'boiboi-5.myharavan.com';
const KV_TOKEN_URL     = 'https://id.kiotviet.vn/connect/token';
const KV_API_BASE      = 'https://public.kiotapi.com';
const NGROK_URL        = process.env.NGROK_PUBLIC_URL || '';

// Dùng os.tmpdir() để tương thích với Render.com (ephemeral filesystem)
// Log sẽ bị reset khi server restart, nhưng không crash
const LOG_FILE = path.join(os.tmpdir(), 'sync_log.json');

// Location ID mặc định của Haravan (Bối Bối Outlet / Kho New Era)
const WEBSITE_LOCATION_ID = Number(process.env.WEBSITE_LOCATION_ID || 3517900);

// ========================= TOKEN CACHE (per-retailer) =========================
// Cache token riêng cho từng retailer theo retailer.id
const _tokenCache = {}; // { retailerId: { token, expiry } }

async function getKVToken(retailer) {
    const cache = _tokenCache[retailer.id];
    if (cache && Date.now() < cache.expiry) return cache.token;
    const res = await axios.post(KV_TOKEN_URL,
        `grant_type=client_credentials&client_id=${retailer.clientId}&client_secret=${retailer.clientSecret}&scopes=PublicApi.Access`,
        { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
    );
    const token = res.data.access_token;
    _tokenCache[retailer.id] = { token, expiry: Date.now() + (res.data.expires_in - 3600) * 1000 };
    console.log(`🔑 [KiotViet] Token mới cấp cho retailer: ${retailer.id}`);
    return token;
}

async function getKVHeaders(retailer) {
    const token = await getKVToken(retailer);
    return { 'Authorization': `Bearer ${token}`, 'Retailer': retailer.id };
}

const getHVHeaders = () => ({
    'Authorization': `Bearer ${HARAVAN_TOKEN}`,
    'X-Haravan-Access-Token': HARAVAN_TOKEN,
    'Content-Type': 'application/json'
});

// ========================= LOG =========================
function readLog() {
    try { if (fs.existsSync(LOG_FILE)) return JSON.parse(fs.readFileSync(LOG_FILE, 'utf8')); }
    catch (e) {}
    return [];
}

function addLog(sku, action, status, message, kv_cost = null) {
    try {
        const logs = readLog();
        logs.unshift({ time: new Date().toISOString(), sku, action, status, message, kv_cost });
        fs.writeFileSync(LOG_FILE, JSON.stringify(logs.slice(0, 500), null, 2));
    } catch (e) { console.error('Lỗi ghi log:', e.message); }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ========================= LẤY DỮ LIỆU KIOTVIET =========================

// Lấy toàn bộ sản phẩm của một retailer (phân trang tự động)
async function fetchAllKVProducts(retailer) {
    const headers = await getKVHeaders(retailer);
    let all = [], pageSize = 100, currentItem = 0, total = null;
    do {
        const res = await axios.get(`${KV_API_BASE}/products`, {
            headers,
            params: { pageSize, currentItem, includeInventory: true }
        });
        const data = res.data;
        if (total === null) total = data.total || 0;
        const items = data.data || [];
        all = all.concat(items);
        currentItem += items.length;
        console.log(`📦 [KiotViet][${retailer.id}] Tải: ${all.length}/${total}`);
        if (items.length < pageSize) break;
    } while (currentItem < total);
    return all;
}

// Lấy chi tiết 1 sản phẩm theo ID từ retailer cụ thể
async function fetchKVProductById(id, retailer) {
    const r = retailer || ALL_RETAILERS[0];
    const headers = await getKVHeaders(r);
    const res = await axios.get(`${KV_API_BASE}/products/${id}`, { headers });
    return res.data;
}

// Gom nhóm các sản phẩm từ KiotViet có cùng tên
function groupKVProductsByName(kvProducts, targetName) {
    const group = {
        masterCode: kvProducts[0].masterCode || kvProducts[0].code,
        name: targetName,
        fullName: kvProducts[0].name,
        vendor: kvProducts[0].tradeMarkName || 'New Era',
        categoryName: kvProducts[0].categoryName || '',
        basePrice: kvProducts[0].basePrice,
        images: [],
        variants: []
    };

    for (const p of kvProducts) {
        const cost = (p.inventories && p.inventories[0]) ? p.inventories[0].cost : (p.cost || 0);
        const onHand = (p.inventories && p.inventories[0]) ? p.inventories[0].onHand : 0;

        // Gom toàn bộ ảnh của các biến thể lại
        if (p.images && p.images.length > 0) {
            p.images.forEach(img => {
                const imgUrl = typeof img === 'string' ? img : img.url;
                if (imgUrl && !group.images.includes(imgUrl)) {
                    group.images.push(imgUrl);
                }
            });
        }

        group.variants.push({
            kv_id: p.id,
            sku: p.code,
            fullName: p.fullName || p.name,
            basePrice: p.basePrice || group.basePrice,
            cost: cost,
            onHand: onHand,
            attributes: p.attributes || []
        });
    }
    return group;
}

// Gom nhóm toàn bộ danh sách KiotViet theo trường name (tên sản phẩm gốc)
function groupByProductName(kvProducts) {
    const groups = new Map();
    for (const p of kvProducts) {
        const key = p.name;
        if (!groups.has(key)) {
            groups.set(key, {
                masterCode: p.masterCode || p.code,
                name: p.name,
                fullName: p.name,
                vendor: p.tradeMarkName || 'New Era',
                categoryName: p.categoryName || '',
                basePrice: p.basePrice,
                images: [],
                variants: []
            });
        }
        const group = groups.get(key);
        const cost = (p.inventories && p.inventories[0]) ? p.inventories[0].cost : (p.cost || 0);
        const onHand = (p.inventories && p.inventories[0]) ? p.inventories[0].onHand : 0;

        if (p.images && p.images.length > 0) {
            p.images.forEach(img => {
                const imgUrl = typeof img === 'string' ? img : img.url;
                if (imgUrl && !group.images.includes(imgUrl)) {
                    group.images.push(imgUrl);
                }
            });
        }

        group.variants.push({
            kv_id: p.id,
            sku: p.code,
            fullName: p.fullName || p.name,
            basePrice: p.basePrice || group.basePrice,
            cost: cost,
            onHand: onHand,
            attributes: p.attributes || []
        });
    }
    return groups;
}

// ========================= MAP KV → HARAVAN =========================

function mapGroupToHaravan(group) {
    const hasVariants = group.variants.length > 1;

    // Lấy danh sách tên thuộc tính (option names) từ các biến thể
    const optionNames = [];
    group.variants.forEach(v => {
        (v.attributes || []).forEach(a => {
            if (a.attributeName && !optionNames.includes(a.attributeName)) {
                optionNames.push(a.attributeName);
            }
        });
    });

    const variants = group.variants.map(v => {
        const attrMap = {};
        (v.attributes || []).forEach(a => { attrMap[a.attributeName] = a.attributeValue; });

        return {
            sku: v.sku,
            price: v.basePrice || group.basePrice || 0,
            inventory_management: 'bizweb',
            inventory_policy: 'continue',
            option1: optionNames[0] ? (attrMap[optionNames[0]] || 'Default Title') : 'Default Title',
            option2: optionNames[1] ? (attrMap[optionNames[1]] || null) : null,
            option3: optionNames[2] ? (attrMap[optionNames[2]] || null) : null,
        };
    });

    const product = {
        title: group.name,
        vendor: group.vendor,
        product_type: group.categoryName,
        variants,
        options: optionNames.length > 0
            ? optionNames.map(n => ({ name: n }))
            : [{ name: 'Title' }]
    };

    if (group.images && group.images.length > 0) {
        product.images = group.images.map(img => ({ src: img })).filter(i => i.src);
    }

    return product;
}

// Lưu giá vốn vào Metafield Haravan (API Haravan không cho sửa cost trực tiếp)
async function saveCostMetafield(haravanProductId, variants) {
    try {
        const costMap = {};
        variants.forEach(v => { if (v.sku) costMap[v.sku] = v.cost || 0; });
        if (Object.keys(costMap).length === 0) return;

        await axios.post(
            `https://${HARAVAN_SHOP}/admin/products/${haravanProductId}/metafields.json`,
            { metafield: { namespace: 'kiotviet_sync', key: 'cost_map', value: JSON.stringify(costMap), value_type: 'string' } },
            { headers: getHVHeaders() }
        );
        console.log(`💰 [Cost] Đã lưu giá vốn product ${haravanProductId}:`, costMap);
    } catch (e) {
        console.warn('⚠️ Lỗi lưu giá vốn metafield:', e.response?.data || e.message);
    }
}

// Đồng bộ tồn kho lên Haravan
async function syncHVInventory(haravanProductId, kvVariants) {
    let variants = [];
    let allHaveIds = false;
    let retries = 0;
    const maxRetries = 6;

    while (!allHaveIds && retries < maxRetries) {
        try {
            const res = await axios.get(`https://${HARAVAN_SHOP}/admin/products/${haravanProductId}.json?t=${Date.now()}`, { headers: getHVHeaders() });
            variants = res.data.product.variants || [];
            if (variants.length > 0) {
                allHaveIds = variants.every(v => v.inventory_item_id != null);
            }
        } catch (err) {
            console.error("Lỗi kiểm tra variant inventory_item_id:", err.response?.data || err.message);
        }
        if (!allHaveIds) {
            retries++;
            await sleep(1500 * retries);
        }
    }

    for (let i = 0; i < variants.length; i++) {
        const variant = variants[i];
        const inventory_item_id = Number(variant.inventory_item_id);
        if (!inventory_item_id) continue;

        // Tìm tồn kho KiotViet tương ứng theo SKU
        const kvVar = kvVariants.find(kv => kv.sku === variant.sku);
        const quantity = kvVar ? (Number(kvVar.onHand) || 0) : 0;

        try {
            // Connect địa điểm
            try {
                await axios.post(`https://${HARAVAN_SHOP}/admin/inventory_levels/connect.json`, {
                    location_id: WEBSITE_LOCATION_ID,
                    inventory_item_id: inventory_item_id
                }, { headers: getHVHeaders() });
            } catch (e) {}

            // Set tồn kho
            await axios.post(`https://${HARAVAN_SHOP}/admin/inventory_levels/set.json`, {
                location_id: WEBSITE_LOCATION_ID,
                inventory_item_id: inventory_item_id,
                available: quantity
            }, { headers: getHVHeaders() });

            console.log(`📦 [Inventory] Đã cập nhật tồn kho variant ${variant.sku}: ${quantity}`);
        } catch (err) {
            console.error(`❌ [Inventory] Lỗi set tồn kho cho ${variant.sku}:`, err.response?.data || err.message);
        }
    }
}

// Tìm sản phẩm Haravan theo SKU (kiểm tra trong variants)
async function findHVProductBySKU(sku) {
    try {
        const res = await axios.get(
            `https://${HARAVAN_SHOP}/admin/products.json?fields=id,title,variants&limit=250`,
            { headers: getHVHeaders() }
        );
        for (const p of (res.data.products || [])) {
            if ((p.variants || []).some(v => v.sku === sku)) return p;
        }
    } catch (e) { console.warn('Lỗi tìm SKU Haravan:', e.message); }
    return null;
}

// Đồng bộ 1 nhóm sản phẩm lên Haravan
async function syncGroupToHaravan(group) {
    const masterSKU = group.masterCode;
    try {
        const haravanPayload = { product: mapGroupToHaravan(group) };
        const firstSKU = group.variants[0]?.sku;
        const existing = firstSKU ? await findHVProductBySKU(firstSKU) : null;

        let haravanProduct;
        if (existing) {
            // Cập nhật sản phẩm có sẵn
            haravanPayload.product.id = existing.id;
            
            // Map ID của variant Haravan cũ để không bị trùng SKU khi update
            haravanPayload.product.variants = haravanPayload.product.variants.map(v => {
                const match = existing.variants.find(hv_v => hv_v.sku === v.sku);
                if (match) {
                    v.id = match.id;
                }
                return v;
            });

            const res = await axios.put(
                `https://${HARAVAN_SHOP}/admin/products/${existing.id}.json`,
                haravanPayload, { headers: getHVHeaders() }
            );
            haravanProduct = res.data.product;
            addLog(masterSKU, 'update', 'success', `Cập nhật: ${group.name} (${group.variants.length} biến thể)`, group.variants[0]?.cost);
        } else {
            // Tạo mới sản phẩm
            const res = await axios.post(
                `https://${HARAVAN_SHOP}/admin/products.json`,
                haravanPayload, { headers: getHVHeaders() }
            );
            haravanProduct = res.data.product;
            addLog(masterSKU, 'create', 'success', `Tạo mới: ${group.name} (${group.variants.length} biến thể)`, group.variants[0]?.cost);
        }

        // Đồng bộ giá vốn
        await saveCostMetafield(haravanProduct.id, group.variants);

        // Đồng bộ tồn kho
        await syncHVInventory(haravanProduct.id, group.variants);

        return { success: true, action: existing ? 'updated' : 'created', masterSKU, haravanId: haravanProduct.id, name: group.name };
    } catch (e) {
        const errMsg = e.response ? JSON.stringify(e.response.data) : e.message;
        addLog(masterSKU, 'sync', 'error', errMsg);
        return { success: false, masterSKU, error: errMsg };
    }
}

// ========================= API ROUTES =========================

// GET /api/kiotviet/retailers — Danh sách retailer đang cấu hình
router.get('/retailers', (req, res) => {
    res.json({ retailers: ALL_RETAILERS.map(r => ({ id: r.id, label: r.label })) });
});

// GET /api/kiotviet/status?retailer=motlab
router.get('/status', async (req, res) => {
    try {
        // Nếu truyền retailer cụ thể thì dùng retailer đó, không thì dùng retailer đầu tiên
        const retailerId = req.query.retailer;
        const retailer = (retailerId ? ALL_RETAILERS.find(r => r.id === retailerId) : null) || ALL_RETAILERS[0];
        if (!retailer) return res.status(404).json({ connected: false, message: 'Không tìm thấy retailer' });

        const headers = await getKVHeaders(retailer);
        const r = await axios.get(`${KV_API_BASE}/products?pageSize=1`, { headers });
        res.json({ connected: true, retailer: retailer.id, total_products: r.data.total || 0, message: '✅ Kết nối KiotViet thành công' });
    } catch (e) {
        res.status(500).json({ connected: false, message: '❌ Lỗi kết nối KiotViet', error: e.message });
    }
});

// GET /api/kiotviet/products?page=1&pageSize=20&retailer=motlab
router.get('/products', async (req, res) => {
    try {
        const pageSize = parseInt(req.query.pageSize) || 20;
        const currentItem = (parseInt(req.query.page) - 1 || 0) * pageSize;
        const retailerId = req.query.retailer;
        const retailer = (retailerId ? ALL_RETAILERS.find(r => r.id === retailerId) : null) || ALL_RETAILERS[0];
        const headers = await getKVHeaders(retailer);
        const response = await axios.get(`${KV_API_BASE}/products`, {
            headers,
            params: { pageSize, currentItem, includeInventory: true }
        });
        res.json({ ...response.data, _retailer: retailer.id });
    } catch (e) {
        res.status(500).json({ message: 'Lỗi lấy sản phẩm KiotViet', error: e.message });
    }
});

// GET /api/kiotviet/products/:id?retailer=motlab
router.get('/products/:id', async (req, res) => {
    try {
        const retailerId = req.query.retailer;
        const retailer = (retailerId ? ALL_RETAILERS.find(r => r.id === retailerId) : null) || ALL_RETAILERS[0];
        const detail = await fetchKVProductById(req.params.id, retailer);
        res.json(detail);
    } catch (e) {
        res.status(500).json({ message: 'Lỗi lấy chi tiết sản phẩm', error: e.message });
    }
});

// POST /api/kiotviet/sync/one — Đồng bộ 1 sản phẩm theo kiotviet_id
// Body: { kiotviet_id, retailer? }
router.post('/sync/one', async (req, res) => {
    try {
        const { kiotviet_id, retailer: retailerId } = req.body;
        if (!kiotviet_id) return res.status(400).json({ message: 'Thiếu kiotviet_id' });

        const retailer = (retailerId ? ALL_RETAILERS.find(r => r.id === retailerId) : null) || ALL_RETAILERS[0];
        const kvProduct = await fetchKVProductById(kiotviet_id, retailer);
        const targetName = kvProduct.name;

        // Lấy toàn bộ biến thể có cùng tên sản phẩm gốc
        const headers = await getKVHeaders(retailer);
        const resList = await axios.get(`${KV_API_BASE}/products`, {
            headers,
            params: { name: targetName, includeInventory: true, pageSize: 100 }
        });
        const kvProducts = resList.data.data || [];
        if (kvProducts.length === 0) kvProducts.push(kvProduct);

        const group = groupKVProductsByName(kvProducts, targetName);
        const result = await syncGroupToHaravan(group);
        res.json(result);
    } catch (e) {
        res.status(500).json({ message: 'Lỗi đồng bộ', error: e.response?.data || e.message });
    }
});

// POST /api/kiotviet/sync/all?retailer=motlab — Đồng bộ toàn bộ 1 retailer (chạy nền)
router.post('/sync/all', async (req, res) => {
    const retailerId = req.query.retailer || req.body?.retailer;
    const retailer = (retailerId ? ALL_RETAILERS.find(r => r.id === retailerId) : null) || ALL_RETAILERS[0];
    res.json({ message: `🚀 Đang đồng bộ retailer "${retailer.id}" trong nền. Xem /api/kiotviet/logs để theo dõi.` });

    (async () => {
        try {
            console.log(`🔄 [Sync All][${retailer.id}] Đang tải toàn bộ sản phẩm KiotViet...`);
            const all = await fetchAllKVProducts(retailer);
            const groups = groupByProductName(all);
            console.log(`📦 [Sync All][${retailer.id}] Gom nhóm: ${all.length} biến thể → ${groups.size} sản phẩm`);

            let success = 0, error = 0;
            for (const group of groups.values()) {
                const result = await syncGroupToHaravan(group);
                if (result.success) success++; else error++;
                await sleep(500); // Tránh rate limit
            }
            console.log(`✅ [Sync All][${retailer.id}] Hoàn tất! Thành công: ${success}, Lỗi: ${error}`);
        } catch (e) {
            console.error(`❌ [Sync All][${retailer.id}] Lỗi nghiêm trọng:`, e.message);
        }
    })();
});

// POST /api/kiotviet/sync/all-retailers — Đồng bộ TẤT CẢ retailer cùng lúc (chạy nền tuần tự)
router.post('/sync/all-retailers', async (req, res) => {
    if (ALL_RETAILERS.length === 0) {
        return res.status(400).json({ message: 'Không có retailer nào được cấu hình' });
    }
    res.json({
        message: `🚀 Bắt đầu đồng bộ ${ALL_RETAILERS.length} retailer: ${ALL_RETAILERS.map(r => r.id).join(', ')}. Xem logs để theo dõi.`,
        retailers: ALL_RETAILERS.map(r => r.id)
    });

    (async () => {
        for (const retailer of ALL_RETAILERS) {
            try {
                console.log(`\n🔄 [Sync All-Retailers] Bắt đầu retailer: ${retailer.id}`);
                const all = await fetchAllKVProducts(retailer);
                const groups = groupByProductName(all);
                console.log(`📦 [${retailer.id}] ${all.length} biến thể → ${groups.size} sản phẩm`);

                let success = 0, error = 0;
                for (const group of groups.values()) {
                    const result = await syncGroupToHaravan(group);
                    if (result.success) success++; else error++;
                    await sleep(500);
                }
                console.log(`✅ [${retailer.id}] Thành công: ${success}, Lỗi: ${error}`);
            } catch (e) {
                console.error(`❌ [${retailer.id}] Lỗi:`, e.message);
            }
            // Nghỉ giữa các retailer để tránh overload
            await sleep(2000);
        }
        console.log('🎉 [Sync All-Retailers] Đã đồng bộ xong tất cả retailer!');
    })();
});

// GET /api/kiotviet/logs
router.get('/logs', (req, res) => {
    const limit = parseInt(req.query.limit) || 50;
    res.json({ logs: readLog().slice(0, limit) });
});

// DELETE /api/kiotviet/logs
router.delete('/logs', (req, res) => {
    try {
        fs.writeFileSync(LOG_FILE, JSON.stringify([], null, 2));
        res.json({ message: 'Đã xóa log' });
    } catch (e) {
        res.status(500).json({ message: 'Lỗi xóa log' });
    }
});

// ========================= WEBHOOK ENDPOINTS =========================

// POST /api/kiotviet/webhook — Nhận dữ liệu real-time từ KiotViet
router.post('/webhook', express.json({ type: '*/*' }), async (req, res) => {
    res.status(200).send('ok');

    const payload = req.body;
    if (!payload) return;

    const type = payload.Type || payload.type || '';
    const notifications = payload.Notifications || payload.notifications || [];

    console.log(`📨 [KiotViet Webhook] Loại: ${type}, Số mục: ${notifications.length}`);

    (async () => {
        for (const item of notifications) {
            try {
                if (type === 'product' || type === 'stockRemain') {
                    const kvId = item.Id || item.id;
                    if (!kvId) continue;

                    console.log(`🔄 [Webhook] Nhận tín hiệu đồng bộ sản phẩm ID=${kvId}`);
                    const kvProduct = await fetchKVProductById(kvId);
                    const targetName = kvProduct.name;

                    // Lấy tất cả biến thể cùng tên để sync chuẩn
                    const headers = await getKVHeaders();
                    const resList = await axios.get(`${KV_API_BASE}/products`, {
                        headers,
                        params: { name: targetName, includeInventory: true, pageSize: 100 }
                    });
                    const kvProducts = resList.data.data || [];
                    if (kvProducts.length === 0) {
                        kvProducts.push(kvProduct);
                    }

                    const group = groupKVProductsByName(kvProducts, targetName);
                    const result = await syncGroupToHaravan(group);
                    if (result.success) {
                        console.log(`✅ [Webhook] Đồng bộ thành công: ${targetName}`);
                    } else {
                        console.error(`❌ [Webhook] Lỗi đồng bộ:`, result.error);
                    }
                }
            } catch (e) {
                console.error(`❌ [Webhook] Lỗi xử lý item:`, e.message);
            }
            await sleep(200);
        }
    })();
});

// GET /api/kiotviet/webhooks — Xem danh sách webhook đã đăng ký
router.get('/webhooks', async (req, res) => {
    try {
        const headers = await getKVHeaders();
        const r = await axios.get('https://public.kiotapi.com/webhooks', { headers });
        res.json(r.data);
    } catch (e) {
        res.status(500).json({ message: 'Lỗi lấy danh sách webhook', error: e.message });
    }
});

// DELETE /api/kiotviet/webhooks/:id — Xóa webhook
router.delete('/webhooks/:id', async (req, res) => {
    try {
        const headers = await getKVHeaders();
        await axios.delete(`https://public.kiotapi.com/webhooks/${req.params.id}`, { headers });
        res.json({ message: 'Đã xóa webhook' });
    } catch (e) {
        res.status(500).json({ message: 'Lỗi xóa webhook', error: e.message });
    }
});

// POST /api/kiotviet/webhooks/register — Đăng ký lại webhook
router.post('/webhooks/register', async (req, res) => {
    try {
        const baseUrl = req.body.url || NGROK_URL;
        const headers = await getKVHeaders();
        const webhookUrl = baseUrl.replace(/\/$/, '') + '/api/kiotviet/webhook';
        const results = [];

        for (const type of ['product', 'stockRemain']) {
            try {
                await axios.post('https://public.kiotapi.com/webhooks', { type, url: webhookUrl }, { headers });
                results.push({ type, status: 'registered', url: webhookUrl });
                console.log(`✅ Đã đăng ký webhook ${type}: ${webhookUrl}`);
            } catch (e) {
                results.push({ type, status: 'error', error: e.response?.data || e.message });
            }
        }
        res.json({ results, webhookUrl });
    } catch (e) {
        res.status(500).json({ message: 'Lỗi đăng ký webhook', error: e.message });
    }
});

// Tự động đăng ký webhook khi server online
async function registerWebhooksAutomatically(baseUrl) {
    try {
        console.log(`📡 [KiotViet Webhook] Đang tự động dọn dẹp và đăng ký mới webhook với URL: ${baseUrl}`);
        const headers = await getKVHeaders();
        const webhookUrl = baseUrl.replace(/\/$/, '') + '/api/kiotviet/webhook';

        // 1. Lấy và dọn dẹp các webhook cũ
        try {
            const listRes = await axios.get('https://public.kiotapi.com/webhooks', { headers });
            const currentWebhooks = listRes.data.data || [];
            for (const wh of currentWebhooks) {
                if (wh.id) {
                    await axios.delete(`https://public.kiotapi.com/webhooks/${wh.id}`, { headers });
                    console.log(`🗑 [KiotViet Webhook] Đã xóa webhook cũ ID: ${wh.id}`);
                }
            }
        } catch (e) {
            console.log('⚠️ [KiotViet Webhook] Lỗi khi dọn dẹp webhook cũ:', e.message);
        }

        // 2. Đăng ký các webhook mới
        for (const type of ['product', 'stockRemain']) {
            try {
                await axios.post('https://public.kiotapi.com/webhooks', { type, url: webhookUrl }, { headers });
                console.log(`✅ [KiotViet Webhook] Đăng ký tự động thành công loại: ${type}`);
            } catch (e) {
                console.error(`❌ [KiotViet Webhook] Đăng ký tự động thất bại loại ${type}:`, e.response?.data || e.message);
            }
        }
    } catch (e) {
        console.error('❌ [KiotViet Webhook] Lỗi trong quá trình đăng ký tự động:', e.message);
    }
}

router.registerWebhooksAutomatically = registerWebhooksAutomatically;
module.exports = router;
