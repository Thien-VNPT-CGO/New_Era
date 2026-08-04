- [ ] Bổ sung cấu hình WEBSITE_VENDOR, WEBSITE_LOCATION_ID, WEBSITE_PRODUCT_TYPE vào code (lấy từ .env, có fallback)
- [ ] enforce ràng buộc Website ở `src/routes/api.routes.js`: filter vendor khi GET /products; khóa vendor + location + product_type khi POST/PUT
- [ ] sửa logic `syncInventory()` để chuẩn hóa inventory về chỉ 1 location, hạn chế xóa nhầm
- [ ] sửa bug đồng bộ ảnh: tăng retry, đảm bảo PUT images đúng src; cập nhật lại dù đã có ảnh nhưng khác src
- [ ] (tuỳ chọn nếu cần) thêm webhook inventory để đồng bộ realtime
- [ ] Chạy server + test nhanh 3 kịch bản: employee (vendor từ SSO), admin full (override website), cập nhật sản phẩm sai location -> tự chuyển về đúng location

