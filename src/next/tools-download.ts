/** Saves a document through the userscript manager's download; reports failures through `onError`. */
import { GM_download } from '$';

export function downloadText(text: string, name: string, mime: string, onError: (message: string) => void): void {
  const blobUrl = URL.createObjectURL(new Blob([text], { type: mime }));
  const release = () => URL.revokeObjectURL(blobUrl);
  GM_download({
    url: blobUrl,
    name,
    onload: release,
    onerror: (event) => {
      release();
      onError(`${event.error}${event.details ? `（${event.details}）` : ''}`);
    },
    ontimeout: () => {
      release();
      onError('浏览器没有在限定时间内响应。');
    },
  });
}

export function downloadJson(text: string, name: string, onError: (message: string) => void): void {
  downloadText(text, name, 'application/json', onError);
}

/** The text should start with a BOM, which spreadsheet apps need to read UTF-8. */
export function downloadCsv(text: string, name: string, onError: (message: string) => void): void {
  downloadText(text, name, 'text/csv;charset=utf-8', onError);
}
