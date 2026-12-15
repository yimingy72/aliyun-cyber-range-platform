export type SortableOpenStackFlavor = {
  id?: string;
  name: string;
  vcpus: number;
  ram: number;
  disk: number;
};

export function sortOpenStackFlavors<T extends SortableOpenStackFlavor>(
  flavors: readonly T[],
): T[] {
  return [...flavors].sort((left, right) => {
    const vcpuDiff =
      (Number.isFinite(left.vcpus) ? left.vcpus : 0) -
      (Number.isFinite(right.vcpus) ? right.vcpus : 0);
    if (vcpuDiff !== 0) return vcpuDiff;
    const ramDiff =
      (Number.isFinite(left.ram) ? left.ram : 0) -
      (Number.isFinite(right.ram) ? right.ram : 0);
    if (ramDiff !== 0) return ramDiff;
    const diskDiff =
      (Number.isFinite(left.disk) ? left.disk : 0) -
      (Number.isFinite(right.disk) ? right.disk : 0);
    if (diskDiff !== 0) return diskDiff;
    const nameDiff = String(left.name ?? '').localeCompare(String(right.name ?? ''));
    if (nameDiff !== 0) return nameDiff;
    return String(left.id ?? '').localeCompare(String(right.id ?? ''));
  });
}
