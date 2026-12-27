import { File, FileArchive, FileCode, FileText, Image } from "lucide-react";

import { fileCategory } from "../state/files";

const icons = { archive: FileArchive, image: Image, text: FileText, code: FileCode, file: File };

type FileIconProps = { path: string; className?: string; size?: 12 };

export function FileIcon({ path, ...props }: FileIconProps) {
  const Icon = icons[fileCategory(path)];
  return <Icon {...props} aria-hidden />;
}
