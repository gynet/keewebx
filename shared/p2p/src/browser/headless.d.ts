// Keep DOM/WebRTC types scoped to the adapter's own TypeScript project.
import type { PairTransport } from '../transport';
export declare const headlessTransport: PairTransport;
export declare function createHeadlessTransport(onRelay: () => void, onDirect?: () => void): PairTransport;
