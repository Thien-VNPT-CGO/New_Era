/**
 * CẬP NHẬT: api.routes.js
 * - Sửa uploadToTmpFiles để hoạt động trong Node (sử dụng form-data)
 * - Sửa syncProductImage để gọi POST /admin/products/{id}/images.json và poll kiểm tra
 * - Cải thiện syncInventory retry/logging
 * - Thêm endpoint webhook skeleton để xử lý product/inventory webhook
 *
 * Lưu ý: cài thêm `form-data` (npm i form-data)
 */

const express = require('express');
const router = express.Router();
const axios = require('axios');
const fs = require('fs');
const path = require('path');
const FormData = require('form-data');

// Thư mục lưu ảnh tạm (Express static sẽ serve từ public/)
const TEMP_IMAGE_DIR = path.join(__dirname, '../../public/temp-images');
if (!fs.existsSync(TEMP_IMAGE_DIR)) {
    fs.mkdirSync(TEMP_IMAGE_DIR, { recursive: true });
}

// Sử dụng Private Token để có FULL quyền truy cập API
const PRIVATE_TOKEN = process.env.HARAVAN_PRIVATE_TOKEN;
const SHOP_DOMAIN = 'boiboi-5.myharavan.com'; // Thay tên shop của bạn vào đây

// ======================= Website constraints =======================
const WEBSITE_VENDOR = process.env.WEBSITE_VENDOR || 'New Era';
const WEBSITE_PRODUCT_TYPE = process.env.WEBSITE_PRODUCT_TYPE || '';
const WEBSITE_LOCATION_ID = Number(process.env.WEBSITE_LOCATION_ID || 3517900);
// ===================================================================

// Cấu hình Header dùng chung cho mọi API gọi sang Haravan
const getHeaders = (extra = {}) => {
    // Một số Haravan/shopify compatible API chấp nhận header X-Shopify-Access-Token / X-Haravan-Access-Token
    // Giữ cả Authorization Bearer để tương thích.
    return Object.assign({
        'Authorization': `Bearer ${PRIVATE_TOKEN}`,
        'X-Haravan-Access-Token': PRIVATE_TOKEN,
        'Content-Type': 'application/json'
    }, extra);
};

// ----------------------------- HELPERS -----------------------------

// --- DEPRECATED: uploadToTempImage (không dùng nữa vì Haravan hỗ trợ upload base64 qua trường attachment) ---

// Map request body => Haravan payload
const mapToHaravanPayload = (data) => {
    const product = {
        title: data.title || 'Sản phẩm chưa đặt tên',
        vendor: data.vendor || '',
        product_type: data.product_type || '',
    };

    if (data.id) product.id = data.id;

    if (data.has_variants && data.options) {
        const validOptions = data.options.filter(opt => opt.name && opt.values && opt.values.trim());
        product.options = validOptions.length > 0 ? validOptions.map(opt => ({ name: opt.name })) : [{ name: 'Title' }];
    } else {
        product.options = [{ name: 'Title' }];
    }

    if (data.has_variants && data.variantsData && data.variantsData.length > 0) {
        product.variants = data.variantsData.map(v => ( {
            ...(v.id ? { id: v.id } : {}),
            option1: v.option1 || 'Default Title',
            option2: v.option2 || null,
            option3: v.option3 || null,
            price: Number(v.cost) || Number(data.cost) || 0,
            sku: v.sku || '',
            barcode: v.barcode || '',
            inventory_management: data.track_inventory ? 'bizweb' : null,
            inventory_policy: v.allow_out_of_stock ? 'continue' : 'deny'
        }));
    } else {
        product.variants = [{
            ...(data.variant_id ? { id: data.variant_id } : {}),
            option1: 'Default Title',
            price: Number(data.cost) || 0,
            sku: data.sku || '',
            barcode: data.barcode || '',
            inventory_management: data.track_inventory ? 'bizweb' : null,
            inventory_policy: data.allow_out_of_stock ? 'continue' : 'deny'
        }];
    }

    // Nếu client đã chuyển thành URL công khai thì dùng
    if (data.image) {
        if (data.image.startsWith('http://') || data.image.startsWith('https://')) {
            product.images = [{ src: data.image }];
        } else if (data.image.startsWith('data:image')) {
            const base64String = data.image.split(',')[1];
            if (base64String) {
                // Thêm filename để Haravan không bị lỗi Unprocessable Entity nếu có check
                product.images = [{ attachment: base64String, filename: `img_${Date.now()}.png` }];
            }
        }
    }

    return { product };
};

// Sleep util
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// Sync inventory to a single target location and optionally zero other locations
const syncInventory = async (productId, data) => {
    if (!data.track_inventory) return;
    const target_location_id = data.selectedWarehouses && data.selectedWarehouses.length > 0 ? Number(data.selectedWarehouses[0]) : WEBSITE_LOCATION_ID;
    if (!target_location_id) return;

    // Wait for Haravan to generate inventory_item_id for variants
    let variants = [];
    let allHaveIds = false;
    let retries = 0;
    const maxRetries = 8;

    while (!allHaveIds && retries < maxRetries) {
        try {
            const freshProductRes = await axios.get(`https://${SHOP_DOMAIN}/admin/products/${productId}.json?t=${Date.now()}`, { headers: getHeaders() });
            variants = freshProductRes.data.product.variants || [];
            if (variants.length > 0) {
                allHaveIds = variants.every(v => v.inventory_item_id != null);
            }
        } catch (err) {
            console.error("Lỗi kiểm tra variant inventory_item_id:", err.response?.data || err.message);
        }
        if (!allHaveIds) {
            retries++;
            await sleep(1500 * retries); // tăng dần
        }
    }

    if (!allHaveIds) {
        console.warn(`⚠️ Một số variant của product ${productId} chưa có inventory_item_id sau ${maxRetries} lần thử.`);
    }

    for (let i = 0; i < variants.length; i++) {
        const variant = variants[i];
        const inventory_item_id = Number(variant.inventory_item_id);
        if (!inventory_item_id) continue;

        let quantity = Number(data.inventory_quantity) || 0;
        if (data.has_variants && data.variantsData && data.variantsData.length > 0) {
            const matchedVariant = data.variantsData.find(v => v.sku === variant.sku) || data.variantsData[i];
            if (matchedVariant) {
                quantity = Number(matchedVariant.inventory_quantity) || 0;
            }
        }

        try {
            // connect inventory item to location (haravan may ignore if already connected)
            try {
                await axios.post(`https://${SHOP_DOMAIN}/admin/inventory_levels/connect.json`, {
                    location_id: target_location_id,
                    inventory_item_id: inventory_item_id
                }, { headers: getHeaders() });
            } catch (e) {
                // ignore connect errors (may already be connected)
            }

            // set available at target location
            await axios.post(`https://${SHOP_DOMAIN}/admin/inventory_levels/set.json`, {
                location_id: target_location_id,
                inventory_item_id: inventory_item_id,
                available: quantity
            }, { headers: getHeaders() });

            // Zero other locations (policy: keep only target location positive)
            const levelsRes = await axios.get(`https://${SHOP_DOMAIN}/admin/inventory_levels.json?inventory_item_ids=${inventory_item_id}&t=${Date.now()}`, { headers: getHeaders() });
            const levels = levelsRes.data.inventory_levels || [];
            for (const level of levels) {
                if (Number(level.location_id) !== target_location_id) {
                    try {
                        await axios.post(`https://${SHOP_DOMAIN}/admin/inventory_levels/set.json`, {
                            location_id: Number(level.location_id),
                            inventory_item_id: inventory_item_id,
                            available: 0
                        }, { headers: getHeaders() });
                    } catch (e) {
                        // không fatal, log để xem
                        console.warn(`Không thể zero location ${level.location_id} cho item ${inventory_item_id}:`, e.response?.data || e.message);
                    }
                }
            }
        } catch (err) {
            console.error(`❌ Lỗi đồng bộ Inventory cho Item ${inventory_item_id}:`, err.response?.data || err.message);
        }
    }

    console.log(`🎉 Hoàn tất đồng bộ tồn kho cho product ${productId} vào location ${target_location_id}`);
};




// ----------------------------- ROUTES -----------------------------

// 1. Lấy danh sách sản phẩm (giữ như cũ, nhưng đảm bảo vendor + location cứng)
router.get('/products', async (req, res) => {
    try {
        const sessionUser = req.session?.user;

        let apiUrl = `https://${SHOP_DOMAIN}/admin/products.json?limit=250&t=${Date.now()}`;
        if (sessionUser && sessionUser.vendor && sessionUser.vendor !== 'ALL') {
            apiUrl += `&vendor=${encodeURIComponent(sessionUser.vendor)}`;
        } else if (!sessionUser) {
            apiUrl += `&vendor=${encodeURIComponent(WEBSITE_VENDOR)}`;
        }

        const response = await axios.get(apiUrl, { headers: getHeaders() });
        let products = response.data.products || [];

        let allInventoryItemIds = [];
        products.forEach(p => {
            p.variants.forEach(v => {
                if (v.inventory_item_id) allInventoryItemIds.push(v.inventory_item_id);
            });
        });

        if (allInventoryItemIds.length > 0) {
            let inventoryLevels = [];
            const chunkSize = 25; // Giảm xuống 25 để tránh vượt quá limit=250 (25 items * 10 kho = 250 records)
            for (let i = 0; i < allInventoryItemIds.length; i += chunkSize) {
                const chunk = allInventoryItemIds.slice(i, i + chunkSize);
                try {
                    // Thêm limit=250 để Haravan trả về đủ tất cả record trong chunk
                    const levelsRes = await axios.get(`https://${SHOP_DOMAIN}/admin/inventory_levels.json?inventory_item_ids=${chunk.join(',')}&limit=250&t=${Date.now()}`, { headers: getHeaders() });
                    inventoryLevels = inventoryLevels.concat(levelsRes.data.inventory_levels || []);
                } catch (err) {
                    console.error("Lỗi lấy chunk inventory levels:", err.response?.data || err.message);
                }
            }

            products = products.map(p => {
                let actualLocationIds = new Set();

                const updatedVariants = p.variants.map(v => {
                    const linkedLevels = inventoryLevels.filter(lvl => String(lvl.inventory_item_id) === String(v.inventory_item_id));
                    linkedLevels.forEach(lvl => actualLocationIds.add(String(lvl.location_id)));

                    const allowedLocs = sessionUser?.allowedLocations || ['ALL'];
                    let realQty = 0;
                    if (allowedLocs.includes('ALL')) {
                        realQty = linkedLevels.reduce((sum, lvl) => sum + (lvl.available || 0), 0);
                    } else {
                        realQty = linkedLevels
                            .filter(lvl => allowedLocs.includes(String(lvl.location_id)))
                            .reduce((sum, lvl) => sum + (lvl.available || 0), 0);
                    }

                    return {
                        ...v,
                        inventory_quantity: realQty
                    };
                });

                return {
                    ...p,
                    variants: updatedVariants,
                    active_locations: Array.from(actualLocationIds)
                };
            });
            
            // Lọc các sản phẩm nếu user bị giới hạn kho
            if (sessionUser && sessionUser.allowedLocations && !sessionUser.allowedLocations.includes('ALL')) {
                const allowed = sessionUser.allowedLocations.map(String);
                products = products.filter(p => {
                    // Cố tình hiển thị tất cả sản phẩm thuộc thương hiệu của user này để họ có thể sửa lỗi sai kho
                    if (sessionUser.vendor && sessionUser.vendor !== 'ALL') return true;
                    // Các trường hợp khác: Nếu sản phẩm chưa gán kho nào thì vẫn cho hiển thị để báo lỗi
                    if (!p.active_locations || p.active_locations.length === 0) return true;
                    
                    return p.active_locations.some(locId => allowed.includes(String(locId)));
                });
            }
        }

        res.json({ products: products });
    } catch (error) {
        console.error("Lỗi lấy sản phẩm:", error.response?.data || error.message);
        res.status(500).json({ message: "Lỗi khi lấy sản phẩm" });
    }
});

// 2. Lấy danh sách kho
router.get('/locations', async (req, res) => {
    try {
        const response = await axios.get(`https://${SHOP_DOMAIN}/admin/locations.json`, { headers: getHeaders() });
        res.json(response.data);
    } catch (error) {
        console.error("Lỗi lấy kho:", error.response?.data || error.message);
        res.status(500).json({ message: "Lỗi khi lấy kho" });
    }
});

// 3. Lấy inventory levels
router.get('/inventory_levels', async (req, res) => {
    try {
        const { inventory_item_ids } = req.query;
        if (!inventory_item_ids) return res.json({ inventory_levels: [] });

        const response = await axios.get(`https://${SHOP_DOMAIN}/admin/inventory_levels.json?inventory_item_ids=${inventory_item_ids}&limit=250`, { headers: getHeaders() });
        res.json(response.data);
    } catch (error) {
        console.error("Lỗi lấy inventory levels:", error.response?.data || error.message);
        res.status(500).json({ message: "Lỗi lấy tồn kho chi tiết" });
    }
});

// 4. Tạo sản phẩm mới (POST)
router.post('/products', async (req, res) => {
    try {
        const sessionUser = req.session?.user;
        
        if (sessionUser && sessionUser.vendor !== 'ALL') {
            req.body.vendor = sessionUser.vendor;
        } else {
            req.body.vendor = req.body.vendor || WEBSITE_VENDOR;
        }
        
        if (WEBSITE_PRODUCT_TYPE) req.body.product_type = WEBSITE_PRODUCT_TYPE;
        
        if (sessionUser && sessionUser.allowedLocations && !sessionUser.allowedLocations.includes('ALL')) {
            const allowed = sessionUser.allowedLocations.map(String);
            if (!req.body.selectedWarehouses || req.body.selectedWarehouses.length === 0) {
                 req.body.selectedWarehouses = [allowed[0]];
            } else {
                 req.body.selectedWarehouses = req.body.selectedWarehouses.filter(wId => allowed.includes(wId));
                 if (req.body.selectedWarehouses.length === 0) {
                     req.body.selectedWarehouses = [allowed[0]];
                 }
            }
        }

        // Sync inventory (Image is now synced inline during product creation)
        const haravanPayload = mapToHaravanPayload(req.body);

        // Create product
        const response = await axios.post(`https://${SHOP_DOMAIN}/admin/products.json`, haravanPayload, { headers: getHeaders() });
        const newProduct = response.data.product;

        await syncInventory(newProduct.id, req.body);

        res.json({ message: "Tạo thành công", product: newProduct });
    } catch (error) {
        console.error("❌ Lỗi tạo sản phẩm:", error.response?.data || error.message);
        res.status(500).json({ message: "Lỗi khi tạo sản phẩm trên Haravan", details: error.response?.data || error.message });
    }
});

// 5. Cập nhật sản phẩm (PUT)
router.put('/products/:id', async (req, res) => {
    try {
        const sessionUser = req.session?.user;
        
        if (sessionUser && sessionUser.vendor !== 'ALL') {
            req.body.vendor = sessionUser.vendor;
        } else {
            req.body.vendor = req.body.vendor || WEBSITE_VENDOR;
        }
        
        if (WEBSITE_PRODUCT_TYPE) req.body.product_type = WEBSITE_PRODUCT_TYPE;
        
        if (sessionUser && sessionUser.allowedLocations && !sessionUser.allowedLocations.includes('ALL')) {
            const allowed = sessionUser.allowedLocations.map(String);
            if (!req.body.selectedWarehouses || req.body.selectedWarehouses.length === 0) {
                 req.body.selectedWarehouses = [allowed[0]];
            } else {
                 req.body.selectedWarehouses = req.body.selectedWarehouses.filter(wId => allowed.includes(wId));
                 if (req.body.selectedWarehouses.length === 0) {
                     req.body.selectedWarehouses = [allowed[0]];
                 }
            }
        }

        // Sync inventory (Image is now synced inline during product update)
        const haravanPayload = mapToHaravanPayload(req.body);
        const response = await axios.put(`https://${SHOP_DOMAIN}/admin/products/${req.params.id}.json`, haravanPayload, { headers: getHeaders() });
        const updatedProduct = response.data.product;

        await syncInventory(updatedProduct.id, req.body);

        res.json({ message: "Cập nhật thành công", product: updatedProduct });
    } catch (error) {
        console.error("❌ Lỗi cập nhật sản phẩm:", error.response?.data || error.message);
        res.status(500).json({ message: "Lỗi khi cập nhật sản phẩm", details: error.response?.data || error.message });
    }
});

// 6. Xóa sản phẩm
router.delete('/products/:id', async (req, res) => {
    try {
        await axios.delete(`https://${SHOP_DOMAIN}/admin/products/${req.params.id}.json`, { headers: getHeaders() });
        res.json({ message: "Đã xóa sản phẩm thành công" });
    } catch (error) {
        console.error("Lỗi xóa sản phẩm:", error.response?.data || error.message);
        res.status(500).json({ message: "Lỗi khi xóa sản phẩm" });
    }
});

// 7. Webhook handler skeleton (đăng ký webhook phía Haravan tới /v1/webhooks/haravan)
//    NOTE: production cần verify HMAC. Tôi giữ cơ chế verify nếu header có.
router.post('/webhooks/haravan', express.json({ type: '*/*' }), async (req, res) => {
    try {
        // If Haravan sends signature header, verify here using HARAVAN_CLIENT_SECRET (recommended)
        const signatureHeader = req.headers['x-haravan-hmac-sha256'] || req.headers['x-hub-signature'] || req.headers['x-hmac'];
        if (signatureHeader && process.env.HARAVAN_CLIENT_SECRET) {
            try {
                const raw = JSON.stringify(req.body);
                const crypto = require('crypto');
                const expected = crypto.createHmac('sha256', process.env.HARAVAN_CLIENT_SECRET).update(raw).digest('base64');
                if (!signatureHeader.includes(expected) && signatureHeader !== expected) {
                    console.warn('⚠️ Webhook signature mismatch');
                    return res.status(401).send('Invalid signature');
                }
            } catch (e) {
                console.warn('Không thể verify webhook signature:', e.message);
            }
        }

        // Topic detection (Haravan may include X-Haravan-Topic / X-Shopify-Topic)
        const topic = req.headers['x-haravan-topic'] || req.headers['x-shopify-topic'] || req.headers['x-topic'] || 'unknown';
        console.log(`📨 Webhook received - topic: ${topic}`);

        // Basic handling examples:
        // - product/create, product/update: update local cache or re-fetch product
        // - inventory_levels/update: use payload or refetch inventory_levels for affected items
        if ((topic && topic.includes('product')) || req.body?.product) {
            const product = req.body.product || req.body;
            console.log('Webhook product payload id=', product?.id);
            // TODO: update local cache or trigger background job to re-sync product/inventory/images
        }

        if ((topic && topic.includes('inventory')) || req.body?.inventory_level) {
            console.log('Webhook inventory payload:', req.body);
            // TODO: update local inventory mapping
        }

        res.status(200).send('ok');
    } catch (err) {
        console.error('Lỗi xử lý webhook:', err.response?.data || err.message);
        res.status(500).send('error');
    }
});

module.exports = router;