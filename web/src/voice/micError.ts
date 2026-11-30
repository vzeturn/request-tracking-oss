/** Plain-language microphone failures with how to fix each (RT-0270); kept free of React so it is unit-tested. */
export function micErrorText(error: unknown): string {
  const name = (error as { name?: string })?.name ?? '';
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return 'Trình duyệt đang chặn micro. Bấm biểu tượng ổ khoá cạnh địa chỉ trang, chọn Cho phép micro rồi bấm micro lại.';
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'Không tìm thấy micro. Cắm tai nghe có micro hoặc kiểm tra micro trong cài đặt máy.';
  if (name === 'NotReadableError' || name === 'AbortError') return 'Micro đang bị ứng dụng khác dùng (Zoom, Meet…). Đóng ứng dụng đó rồi thử lại.';
  return 'Không bật được micro. Hãy thử lại hoặc gõ chữ.';
}
