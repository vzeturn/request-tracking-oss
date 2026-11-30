import { ATTACHMENT_REF } from '@shared';

/** Turns a picture reference written in a description into a URL the browser can show, or null when it is gone. */
export type ResolveImage = (src: string) => string | null;

const IMAGE_EXT: Record<string, string> = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp' };

/**
 * A pasted screenshot arrives as "image.png" every time; it gets a unique ASCII name so the uploaded attachment keeps
 * that exact name and the description can point at it with `att:<name>`.
 */
export function pastedName(file: File, now: number, index: number): string {
  const ext = IMAGE_EXT[file.type] ?? (file.name.split('.').pop() || 'png').toLowerCase();
  return `anh-${now}-${index + 1}.${ext}`;
}

/** The attachment name an `att:` reference points to, or null for anything else. */
export function refName(src: string): string | null {
  return src.startsWith(ATTACHMENT_REF) ? decodeURIComponent(src.slice(ATTACHMENT_REF.length)) : null;
}

export const refOf = (name: string): string => `${ATTACHMENT_REF}${encodeURIComponent(name)}`;

/** Builds the resolver from the names already uploaded (name -> attachment URL) and files picked but not yet sent. */
export function resolverFrom(uploaded: Map<string, string>, pending: Map<string, string>): ResolveImage {
  return (src) => {
    const name = refName(src);
    if (name === null) return null;
    return pending.get(name) ?? uploaded.get(name) ?? null;
  };
}
