/// <reference types="vite/client" />

import type { ConverterApi } from '../../main/preload';

declare global {
  interface Window {
    converter: ConverterApi;
    webkitAudioContext?: typeof AudioContext;
  }
}
