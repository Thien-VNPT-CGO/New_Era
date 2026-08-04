require('dotenv').config();
const express = require('express');
const session = require('express-session');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;
const IS_PRODUCTION = process.env.NODE_ENV === 'production';

// Cấu hình Session để lưu trạng thái đăng nhập
app.use(session({
    secret: process.env.SESSION_SECRET || 'haravan_secret_key_123',
    resave: false,
    saveUninitialized: true,
    cookie: { 
        secure: IS_PRODUCTION, // true trên Render (HTTPS), false khi local
        httpOnly: true
    }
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

// ========================= ERROR HANDLERS =========================

// 404 handler: Trả về JSON thay vì plain text "Not Found" (fix cho Express 5)
app.use((req, res) => {
    res.status(404).json({ error: 'Not Found', path: req.path });
});

// Global error handler: Bắt mọi lỗi chưa được xử lý
app.use((err, req, res, next) => {
    console.error('❌ Server Error:', err.message);
    res.status(err.status || 500).json({ error: err.message || 'Internal Server Error' });
});

// Khởi chạy Server
app.listen(PORT, async () => {
    console.log(`🚀 Server đang chạy tại cổng: ${PORT}`);
    console.log(`🌍 Môi trường: ${process.env.NODE_ENV || 'development'}`);

    // NGROK: Chỉ chạy khi ở môi trường local (không phải production)
    if (!IS_PRODUCTION) {
        try {
            const ngrok = require('@ngrok/ngrok');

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
    } else {
        // Trên Render: URL public chính là URL của service
        const renderUrl = process.env.RENDER_EXTERNAL_URL || `https://your-app.onrender.com`;
        app.locals.ngrokUrl = renderUrl;
        console.log(`🌐 Public URL (Render): ${renderUrl}`);
        console.log(`👉 Callback URL cho Haravan App: ${renderUrl}/auth/callback`);
        console.log(`👉 Webhook Endpoint: ${renderUrl}/api/webhooks`);

        // Đăng ký lại KiotViet Webhooks với URL Render
        try {
            await kiotvietRoutes.registerWebhooksAutomatically(renderUrl);
        } catch (webhookError) {
            console.error('❌ Lỗi tự động đăng ký webhook KiotViet:', webhookError.message);
        }
    }
});