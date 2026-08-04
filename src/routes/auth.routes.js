const express = require('express');
const router = express.Router();
const axios = require('axios');

const CLIENT_ID = process.env.HARAVAN_CLIENT_ID;
const CLIENT_SECRET = process.env.HARAVAN_CLIENT_SECRET;

// 1. Endpoint: Chuyển hướng người dùng sang trang Login
router.get('/haravan', (req, res) => {
    const protocol = req.headers['x-forwarded-proto'] || req.protocol;
    const host = req.headers.host;
    const redirectUri = `${protocol}://${host}/auth/callback`;

    // 🏆 GIẢI PHÁP TRIỆT ĐỂ: Chỉ dùng SSO để định danh nhân viên (Lấy Email, Group, Location).
    // Bỏ hết các quyền read_products... để VĨNH VIỄN không còn bị màn hình đỏ invalid_scope.
    const scopes = 'openid profile email org'; 
    const authUrl = `https://accounts.haravan.com/connect/authorize?response_type=code&client_id=${CLIENT_ID}&scope=${encodeURIComponent(scopes)}&redirect_uri=${redirectUri}&response_mode=query`;
    
    res.redirect(authUrl);
});

// 2. Endpoint: Nhận Callback sau khi đăng nhập và PHÂN QUYỀN
router.get('/callback', async (req, res) => {
    const { code, error } = req.query;
    if (error || !code) return res.status(400).send('Lỗi xác thực hoặc từ chối cấp quyền');

    const protocol = req.headers['x-forwarded-proto'] || req.protocol;
    const host = req.headers.host;
    const redirectUri = `${protocol}://${host}/auth/callback`;

    try {
        const params = new URLSearchParams();
        params.append('grant_type', 'authorization_code');
        params.append('client_id', CLIENT_ID);
        params.append('client_secret', CLIENT_SECRET);
        params.append('redirect_uri', redirectUri);
        params.append('code', code);

        const tokenResponse = await axios.post(`https://accounts.haravan.com/connect/token`, params, {
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' }
        });

        const { access_token, id_token } = tokenResponse.data;
        
        // --- BÓC TÁCH THÔNG TIN VÀ PHÂN QUYỀN ĐỘNG TỪ HARAVAN ---
        
        const payloadBase64 = id_token.split('.')[1];
        const decodedPayload = JSON.parse(Buffer.from(payloadBase64, 'base64').toString('utf8'));
        
        const userInfoRes = await axios.get('https://accounts.haravan.com/connect/userinfo', {
            headers: { 'Authorization': `Bearer ${access_token}` }
        });
        const userInfo = userInfoRes.data;

        const userProfile = { ...decodedPayload, ...userInfo };
        const email = userProfile.email || "unknown@domain.com";
        const name = userProfile.name || userProfile.given_name || email;

        const profileString = JSON.stringify(userProfile);
        
        const locationMatches = [...profileString.matchAll(/locations\/(\d+)/g)];
        let allowedLocations = locationMatches.map(match => match[1]);

        const groupMatches = [...profileString.matchAll(/group_permissions\/(\d+)/g)];
        const groupPermissions = groupMatches.map(match => match[1]); 

        if (allowedLocations.length === 0) {
            allowedLocations = ['ALL'];
        }

        let vendor = 'ALL';

        if (groupPermissions.includes('4086746')) {
            vendor = 'UMBOMILK';
        }

        if (profileString.includes('accounts/200003637383')) {
            vendor = 'ALL';
            allowedLocations = ['3517900']; // Chỉ có quyền kho Ngọc Anh New Era
        }

        // --- RÀNG BUỘC CỨNG CHO TÀI KHOẢN ĐẶC BIỆT ---
        if (email === 'umbomilk.system@tokmail.net') {
            vendor = 'New Era';
            allowedLocations = ['3517900']; // Chỉ có quyền kho Ngọc Anh New Era (ID: 3517900)
        }

        if (email === 'nguyenthanhthien.dev.1602@gmail.com') {
            vendor = 'New Era';
            allowedLocations = ['3517900'];
        }

        // Đọc danh sách email bị giới hạn từ file cấu hình .env
        const restrictedEmails = (process.env.WEBSITE_RESTRICTED_EMAILS || '')
            .split(',')
            .map(e => e.trim().toLowerCase())
            .filter(Boolean);

        // Website rule override: luôn áp "New Era" + "3517900" cho user thuộc restricted
        const shouldApplyWebsiteConstraints = restrictedEmails.includes(email.toLowerCase());

        if (shouldApplyWebsiteConstraints) {
            vendor = 'New Era';
            allowedLocations = ['3517900'];
        }

        // Nếu .env có cấu hình áp cho user full quyền (danh sách emails), thì cũng override tương tự
        const websiteOverrideEmails = (process.env.WEBSITE_OVERRIDE_EMAILS || '')
            .split(',')
            .map(e => e.trim().toLowerCase())
            .filter(Boolean);

        if (websiteOverrideEmails.includes(email.toLowerCase())) {
            vendor = 'New Era';
            allowedLocations = ['3517900'];
        }
        // ---------------------------------------------


        const userData = {
            username: email,
            name: name,
            vendor: vendor, 
            allowedLocations: allowedLocations 
        };

        console.log("✅ User đăng nhập:", email);
        console.log("✅ Các Kho (Locations) được cấp:", allowedLocations);
        console.log("✅ Các Nhóm quyền (Groups):", groupPermissions);
        console.log("✅ Vendor:", vendor);

        // Lưu thông tin định danh vào phiên làm việc
        req.session.user = userData;

        res.redirect(`/?session=${encodeURIComponent(JSON.stringify(userData))}`);

    } catch (error) {
        console.error("Lỗi lấy token:", error.response ? error.response.data : error.message);
        res.status(500).send('Xác thực thất bại.');
    }
});

router.get('/logout', (req, res) => {
    req.session.destroy();
    res.redirect('/');
});

module.exports = router;