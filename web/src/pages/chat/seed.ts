/** The quiet note a /chat?project=<id> link adds to the first turn, so the assistant files the request there. */
export const projectNote = (id: string, name: string): string => `[Dự án đã chọn: ${name} (${id})]`;
