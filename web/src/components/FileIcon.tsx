import { File, FileArchive, FileCode, FileText, Image } from "lucide-react";

import { fileCategory } from "../state/files";

const icons = { archive: FileArchive, image: Image, text: FileText, code: FileCode, file: File };

export function FileIcon({ path, className }: { path: string; className?: string }) {
  const Icon = icons[fileCategory(path)];
  return <Icon className={className} aria-hidden />;
}
