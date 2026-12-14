// Cấu hình VTV Grid. Có thể sửa file này (qua SSH) mà không cần build lại ipk.
window.CONFIG = {
  // File danh sách kênh (.txt) trên Google Drive: dán link chia sẻ "Bất kỳ ai có đường liên kết" hoặc chỉ mã file.
  // Mỗi dòng:  Tên kênh|https://vtvgo.vn/channel/vtv1   (hoặc link m3u8 trực tiếp)
  LIST_URL: "https://drive.google.com/file/d/1G6403MpzYW3aszUX33vj3CmCwKN_wqKb/view?usp=sharing",
  // API lấy luồng phát (POST JSON), giống bản Android / Tizen
  API_URL: "https://api.vtvdigital.org/live-channel/v21.0/playback/source"
};
