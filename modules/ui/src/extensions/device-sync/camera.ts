import jsQR from 'jsqr';

// The video is visible only during an explicit scan. Sample the same center
// square the user sees with object-fit: cover, without recording any frames.
export async function readCamera(video: HTMLVideoElement, signal: AbortSignal): Promise<string> {
    const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
        audio: false
    });
    const canvas = document.createElement('canvas');
    try {
        // Permission prompts can outlive the pairing panel.
        if (signal.aborted || document.hidden) throw Error('canceled');
        const track = stream.getVideoTracks()[0];
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!track || track.readyState === 'ended' || !ctx) throw Error('camera');
        video.muted = true;
        video.playsInline = true;
        video.srcObject = stream;

        return await new Promise<string>((resolve, reject) => {
            let timer: number;
            const timeout = window.setTimeout(() => finish(undefined, 'qr'), 60000);
            const interrupted = () => finish(undefined, 'camera');
            function finish(value?: string, reason?: string) {
                clearTimeout(timer);
                clearTimeout(timeout);
                signal.removeEventListener('abort', interrupted);
                track.removeEventListener('ended', interrupted);
                video.removeEventListener('error', interrupted);
                if (value !== undefined) resolve(value);
                else reject(Error(reason));
            }
            function sample() {
                if (signal.aborted || document.hidden) return interrupted();
                const { videoWidth: w, videoHeight: h } = video;
                const side = Math.min(w, h);
                if (video.readyState >= 2 && side) {
                    const size = Math.min(side, 640);
                    if (canvas.width !== size || canvas.height !== size) canvas.width = canvas.height = size;
                    try {
                        ctx!.drawImage(video, (w - side) / 2, (h - side) / 2, side, side, 0, 0, size, size);
                        const pixels = ctx!.getImageData(0, 0, size, size);
                        const result = jsQR(pixels.data, size, size, { inversionAttempts: 'dontInvert' });
                        if (result) return finish(result.data);
                    } catch { return interrupted(); }
                }
                timer = window.setTimeout(sample, 180);
            }
            signal.addEventListener('abort', interrupted);
            track.addEventListener('ended', interrupted);
            video.addEventListener('error', interrupted);
            video.play().catch(interrupted);
            sample();
        });
    } finally {
        for (const track of stream.getTracks()) track.stop();
        if (video.srcObject === stream) video.srcObject = null;
        canvas.width = canvas.height = 0;
    }
}
