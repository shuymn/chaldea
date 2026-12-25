import type { Host } from "./protocol";

const longestSlug = 56;

export function unusedHostId(name: string, hosts: readonly Pick<Host, "id">[]): string {
  const slug =
    name
      .toLowerCase()
      .slice(0, longestSlug)
      .replaceAll(/[^a-z\d]+/g, "-")
      .replaceAll(/^-+|-+$/g, "") || "host";
  const used = new Set(hosts.map(({ id }) => id));
  let id = slug;
  for (let suffix = 2; used.has(id); suffix++) {
    id = `${slug}-${suffix}`;
  }
  return id;
}
