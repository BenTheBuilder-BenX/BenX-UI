import QRCode from 'qrcode';

function pngChunk(type: string, data: Uint8Array) {
  const chunk = new Uint8Array(data.length + 12);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.length);
  chunk.set(new TextEncoder().encode(type), 4);
  chunk.set(data, 8);
  let crc = 0xffffffff;
  for (const byte of chunk.subarray(4, -4)) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  view.setUint32(chunk.length - 4, ~crc);
  return chunk;
}

// Telegram needs raster photos. Keep subscription secrets inside the Worker and
// encode 8 black/white pixels per byte, with a four-module quiet zone.
export async function subscriptionPng(url: string) {
  const { modules } = QRCode.create(url, { errorCorrectionLevel: 'M' });
  const width = (modules.size + 8) * 8;
  const header = new Uint8Array(13), view = new DataView(header.buffer);
  view.setUint32(0, width);
  view.setUint32(4, width);
  header[8] = 1; // 1-bit grayscale, no interlacing
  const stride = 1 + width / 8;
  const pixels = new Uint8Array(stride * width).fill(255);
  for (let y = 0; y < width; y++) {
    const offset = y * stride, row = (y >> 3) - 4;
    pixels[offset] = 0; // no row filter
    if (row < 0 || row >= modules.size) continue;
    for (let x = 0; x < modules.size; x++) if (modules.get(row, x)) pixels[offset + 5 + x] = 0;
  }
  const compressed = new Blob([pixels]).stream().pipeThrough(new CompressionStream('deflate'));
  const data = new Uint8Array(await new Response(compressed).arrayBuffer());
  return new Blob([new Uint8Array([137,80,78,71,13,10,26,10]), pngChunk('IHDR', header), pngChunk('IDAT', data), pngChunk('IEND', new Uint8Array())], { type: 'image/png' });
}

export function subscriptionQR(url:string){
  const {modules}=QRCode.create(url,{errorCorrectionLevel:'L'}),size=modules.size;
  let path='';for(let y=0;y<size;y++)for(let x=0;x<size;x++)if(modules.get(y,x))path+=`M${x+4} ${y+4}h1v1h-1z`;
  return 'data:image/svg+xml;base64,'+btoa(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size+8} ${size+8}"><rect width="100%" height="100%" fill="white"/><path d="${path}" fill="black"/></svg>`);
}
