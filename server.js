require('dotenv').config();
const express = require('express');
const ngrok = require('@ngrok/ngrok');
const session = require('express-session');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

// Cấu hình Session để lưu trạng thái đăng nhập
app.use(session({
    secret: 'haravan_secret_key_123',
    resave: false,
    saveUninitialized: true,
    cookie: { secure: false } // Đặt false vì chúng ta đang chạy local/ngrok
}));

// Middleware parse JSON (TĂNG GIỚI HẠN LÊN 50MB ĐỂ UP ẢNH BASE64)
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

// Cấu hình phục vụ file giao diện (Frontend) từ thư mục public
app.use(express.static(path.join(__dirname, 'public')));

// Import Routes
const authRoutes = require('./src/routes/auth.routes');
app.use('/auth', authRoutes);

// THÊM 2 DÒNG NÀY ĐỂ KÍCH HOẠT API GIAO TIẾP VỚI HARAVAN
const apiRoutes = require('./src/routes/api.routes');
app.use('/v1', apiRoutes); // Prefix /v1 khớp với React API_BASE_URL

// KiotViet Sync Routes
const kiotvietRoutes = require('./src/routes/kiotviet.routes');
app.use('/api/kiotviet', kiotvietRoutes);

// Trang chủ sẽ tự động gọi file index.html
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Khởi chạy Server
app.listen(PORT, async () => {
    console.log(`🚀 Server đang chạy tại cổng: ${PORT}`);

    // TÍCH HỢP NGROK TỰ ĐỘNG
    try {
        if (!process.env.NGROK_AUTH_TOKEN) {
            console.log('⚠️ Cảnh báo: Chưa tìm thấy NGROK_AUTH_TOKEN trong file .env');
            return;
        }

        // Khởi tạo Ngrok qua thư viện chính chủ
        const listener = await ngrok.forward({
            addr: PORT,
            authtoken: process.env.NGROK_AUTH_TOKEN
        });
        
        const url = listener.url();
        app.locals.ngrokUrl = url; // Lưu URL công khai để API routes dùng cho image sync
        console.log(`🌍 Ngrok Public URL: ${url}`);
        console.log(`👉 Copy URL này dán vào Callback URL của Haravan App: ${url}/auth/callback`);
        console.log(`👉 Webhook Endpoint: ${url}/api/webhooks`);

        // Tự động dọn dẹp và đăng ký lại KiotViet Webhooks với URL ngrok mới
        try {
            await kiotvietRoutes.registerWebhooksAutomatically(url);
        } catch (webhookError) {
            console.error('❌ Lỗi tự động đăng ký webhook KiotViet:', webhookError.message);
        }
        
        // Xử lý ngắt kết nối an toàn (Graceful Shutdown)
        const cleanup = async () => {
            console.log('\n🔴 Đang ngắt kết nối Ngrok...');
            try {
                await ngrok.disconnect();
            } catch (e) {}
            process.exit(0);
        };

        process.on('SIGINT', cleanup);  // Khi bấm Ctrl+C
        process.on('SIGTERM', cleanup); // Khi tắt terminal
        
    } catch (error) {
        console.error('❌ Lỗi khởi chạy Ngrok:', error.message);
    }
});