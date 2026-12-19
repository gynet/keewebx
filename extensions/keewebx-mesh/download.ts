export function download(name: string, contents: ArrayBuffer | string) {
    const link = document.createElement('a');
    link.href = URL.createObjectURL(new Blob([contents], { type: 'application/octet-stream' }));
    link.download = name;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(link.href), 10000);
}
