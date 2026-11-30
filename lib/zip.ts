import JSZip from "jszip";

export interface ZipEntry {
  name: string;
  buffer: Buffer;
}

/** Build a ZIP archive from in-memory files. */
export async function createZip(files: ZipEntry[]): Promise<Buffer> {
  const zip = new JSZip();
  const used = new Set<string>();
  for (const file of files) {
    let name = file.name;
    let i = 1;
    while (used.has(name)) {
      const dot = file.name.lastIndexOf(".");
      name = dot > 0 ? `${file.name.slice(0, dot)}_${i}${file.name.slice(dot)}` : `${file.name}_${i}`;
      i++;
    }
    used.add(name);
    zip.file(name, file.buffer);
  }
  return zip.generateAsync({
    type: "nodebuffer",
    compression: "DEFLATE",
    compressionOptions: { level: 6 },
  });
}
