import { extensionOf } from "../state/files";

export type ImageType = "image/png" | "image/jpeg" | "image/webp";
export type Size = { width: number; height: number };
export type Encoding = Size & { type: ImageType; quality?: number };
export type DecodedImage = Size & {
  encode: (encoding: Encoding) => Promise<Blob>;
  close: () => void;
};
export type DecodeImage = (file: File) => Promise<DecodedImage>;

export const maxImageBytes = 3.5 * 1024 * 1024;
export const maxImageEdge = 2000;

const signatureBytes = 16;
const scales = [1, 0.75, 0.55];
const qualities = [0.9, 0.82, 0.72, 0.6];
const extensions: Record<ImageType, readonly [string, ...string[]]> = {
  "image/png": ["png"],
  "image/jpeg": ["jpg", "jpeg"],
  "image/webp": ["webp"],
};
const attachableExtensions = new Set([
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "bmp",
  "avif",
  "heic",
  "heif",
  "tif",
  "tiff",
  "ico",
]);

export function isImageFile({ name, type }: Pick<File, "name" | "type">): boolean {
  return type.startsWith("image/") || (type === "" && attachableExtensions.has(extensionOf(name)));
}

export function sniffImage(bytes: Uint8Array): ImageType | "lossless" | "lossy" {
  const text = String.fromCharCode(...bytes.subarray(0, signatureBytes));
  if (text.startsWith("\x89PNG\r\n\x1a\n")) {
    return "image/png";
  }
  if (text.startsWith("\xff\xd8\xff")) {
    return "image/jpeg";
  }
  if (text.startsWith("RIFF") && text.startsWith("WEBP", 8)) {
    return "image/webp";
  }
  return text.startsWith("GIF8") || text.startsWith("BM") ? "lossless" : "lossy";
}

export function scaledWithin({ width, height }: Size, edge: number): Size {
  const scale = Math.min(1, edge / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

export function renamedFor(name: string, type: ImageType): string {
  const dot = name.lastIndexOf(".");
  const known = extensions[type];
  if (dot > 0 && known.includes(name.slice(dot + 1).toLowerCase())) {
    return name;
  }
  return `${dot > 0 ? name.slice(0, dot) : name || "image"}.${known[0]}`;
}

function targetsOf(source: ReturnType<typeof sniffImage>): ImageType[] {
  switch (source) {
    case "image/jpeg":
      return ["image/jpeg"];
    case "image/png":
    case "lossless":
      return ["image/png", "image/webp", "image/jpeg"];
    default:
      return ["image/webp", "image/jpeg"];
  }
}

async function encodeWithin(image: DecodedImage, types: readonly ImageType[]): Promise<Blob> {
  const edge = Math.min(maxImageEdge, Math.max(image.width, image.height));
  for (const scale of scales) {
    const size = scaledWithin(image, edge * scale);
    for (const type of types) {
      for (const quality of type === "image/png" ? [undefined] : qualities) {
        // oxlint-disable-next-line no-await-in-loop -- Each attempt runs only when the last was too large.
        const blob = await image.encode({ ...size, type, ...(quality && { quality }) });
        // Browsers encode PNG when they lack the requested type, as Safari does for WebP.
        if (blob.type !== type) {
          break;
        }
        if (blob.size <= maxImageBytes) {
          return blob;
        }
      }
    }
  }
  throw new Error("The image is too large to attach");
}

const decodeInBrowser: DecodeImage = async (file) => {
  const bitmap = await createImageBitmap(file);
  return {
    width: bitmap.width,
    height: bitmap.height,
    close: () => bitmap.close(),
    encode: ({ width, height, type, quality }) => {
      const canvas = new OffscreenCanvas(width, height);
      const context = canvas.getContext("2d");
      if (!context) {
        throw new Error("The image could not be converted");
      }
      if (type === "image/jpeg") {
        context.fillStyle = "white";
        context.fillRect(0, 0, width, height);
      }
      context.imageSmoothingQuality = "high";
      context.drawImage(bitmap, 0, 0, width, height);
      return canvas.convertToBlob({ type, ...(quality !== undefined && { quality }) });
    },
  };
};

export async function prepareImage(file: File, decode = decodeInBrowser): Promise<File> {
  const source = sniffImage(new Uint8Array(await file.slice(0, signatureBytes).arrayBuffer()));
  const image = await decode(file).catch(() => {
    throw new Error("The image could not be read");
  });
  try {
    const accepted = source in extensions;
    const small = Math.max(image.width, image.height) <= maxImageEdge;
    if (accepted && small && file.size <= maxImageBytes) {
      return file;
    }
    const blob = await encodeWithin(image, targetsOf(source));
    return new File([blob], renamedFor(file.name, blob.type as ImageType), { type: blob.type });
  } finally {
    image.close();
  }
}
