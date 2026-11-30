import type { Entry } from '../entry';

/** Line notes on a delivered diff (RT-1535, Orca F1; pages/detail/DiffNotes.tsx). */
export const diffNotes = {
  'tab.diffNotes': { en: 'Line notes', vi: 'Ghi chú dòng' },
  'dn.title': { en: 'Notes on the delivered diff', vi: 'Ghi chú trên diff bàn giao' },
  'dn.addNote': { en: 'Add a note on this line', vi: 'Thêm ghi chú cho dòng này' },
  'dn.notePh': { en: 'What should change on this line?', vi: 'Dòng này cần sửa gì?' },
  'dn.save': { en: 'Save note', vi: 'Lưu ghi chú' },
  'dn.send': { en: 'Send notes ({n})', vi: 'Gửi ghi chú ({n})' },
  'dn.sent': { en: 'Notes sent: the request is back in progress', vi: 'Đã gửi ghi chú: yêu cầu quay lại đang làm' },
  'dn.resolve': { en: 'Mark done', vi: 'Đánh dấu xong' },
  'dn.list': { en: 'All notes ({n})', vi: 'Tất cả ghi chú ({n})' },
  'dn.noDiff': { en: 'No diff attached to this delivery yet.', vi: 'Bản bàn giao này chưa có diff.' },
  'dn.noNotes': { en: 'No notes yet. Use + on a changed line.', vi: 'Chưa có ghi chú. Bấm + ở dòng đã đổi.' },
  'dn.state.open': { en: 'Open', vi: 'Đang mở' },
  'dn.state.sent': { en: 'Sent', vi: 'Đã gửi' },
  'dn.state.outdated': { en: 'Outdated', vi: 'Đã cũ', hint: 'Lần bàn giao sau đã xoá dòng này; ghi chú vẫn được giữ.' },
  'dn.state.resolved': { en: 'Done', vi: 'Đã xong' },
} satisfies Record<string, Entry>;
