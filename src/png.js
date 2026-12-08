// SVG -> PNG for the weekly email's charts. Runs inside the Worker using the
// vendored resvg WebAssembly build and bundled fonts (see src/vendor/README.md).
// Kept in its own file so the rest of the code never touches the wasm.
import { initWasm, Resvg } from './vendor/resvg.mjs';
import wasmModule from './vendor/resvg.wasm';
import fontRegular from './vendor/LiberationSans-Regular.ttf';
import fontBold from './vendor/LiberationSans-Bold.ttf';

let ready = null;

// Returns a Uint8Array PNG, drawn at `scale` times the SVG's size (2 = sharp
// on phones; the email shows it at the original width).
export async function svgToPng(svg, scale) {
  if (!ready) ready = initWasm(wasmModule);
  await ready;
  const r = new Resvg(svg, {
    fitTo: { mode: 'zoom', value: scale || 2 },
    font: {
      fontBuffers: [new Uint8Array(fontRegular), new Uint8Array(fontBold)],
      defaultFontFamily: 'Liberation Sans',
      loadSystemFonts: false
    }
  });
  return r.render().asPng();
}
