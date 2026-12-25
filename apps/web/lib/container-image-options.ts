import type { OpenStackContainerImage } from './admin-types';

type ContainerImageOptionSource = Pick<
  OpenStackContainerImage,
  'id' | 'displayName' | 'repository' | 'tag' | 'imageReference' | 'registryUrl'
>;

export function stripRegistryHostPrefix(reference: string): string {
  const trimmed = reference.trim();
  if (!trimmed) return '';
  const withoutScheme = trimmed.replace(/^https?:\/\//i, '');
  const slashIndex = withoutScheme.indexOf('/');
  if (slashIndex <= 0) return withoutScheme;
  const firstSegment = withoutScheme.slice(0, slashIndex);
  if (firstSegment.includes('.') || firstSegment.includes(':') || firstSegment === 'localhost') {
    return withoutScheme.slice(slashIndex + 1);
  }
  return withoutScheme;
}

function extractRegistryHost(image: Pick<ContainerImageOptionSource, 'registryUrl' | 'imageReference'>): string {
  const ref = (image.imageReference ?? '').trim().replace(/^https?:\/\//i, '');
  const slashIndex = ref.indexOf('/');
  if (slashIndex > 0) {
    const first = ref.slice(0, slashIndex);
    if (first.includes('.') || first.includes(':') || first === 'localhost') {
      return first;
    }
  }
  return (image.registryUrl ?? '').trim().replace(/^https?:\/\//i, '').replace(/\/+$/, '');
}

function buildConciseImageLabel(
  image: Pick<ContainerImageOptionSource, 'displayName' | 'repository' | 'tag' | 'imageReference'>,
): string {
  const repoTag = image.repository
    ? `${image.repository.trim()}:${(image.tag || 'latest').trim()}`
    : stripRegistryHostPrefix(image.imageReference);
  const rawDisplay = (image.displayName ?? '').trim();
  const conciseDisplay = rawDisplay ? stripRegistryHostPrefix(rawDisplay) : '';

  if (!conciseDisplay || conciseDisplay === repoTag) {
    return repoTag || image.imageReference;
  }
  return `${conciseDisplay} · ${repoTag}`;
}

export function buildContainerImageSelectOptions(
  images: ContainerImageOptionSource[],
  currentImageRef?: string,
): Array<{ label: string; value: string }> {
  const baseItems = images.map((img) => ({
    img,
    baseLabel: buildConciseImageLabel(img),
    host: extractRegistryHost(img),
  }));

  const labelCounts = new Map<string, number>();
  const labelHostCounts = new Map<string, number>();
  for (const item of baseItems) {
    labelCounts.set(item.baseLabel, (labelCounts.get(item.baseLabel) ?? 0) + 1);
    const key = `${item.baseLabel}\0${item.host}`;
    labelHostCounts.set(key, (labelHostCounts.get(key) ?? 0) + 1);
  }

  const options = baseItems.map(({ img, baseLabel, host }) => {
    if ((labelCounts.get(baseLabel) ?? 0) <= 1) {
      return {
        label: baseLabel,
        value: img.imageReference,
      };
    }
    const hostKey = `${baseLabel}\0${host}`;
    const disambiguator =
      host && (labelHostCounts.get(hostKey) ?? 0) <= 1 ? host : img.id.slice(0, 8);
    return {
      label: disambiguator ? `${baseLabel} · ${disambiguator}` : baseLabel,
      value: img.imageReference,
    };
  });

  const rawCurrent = currentImageRef ?? '';
  const trimmedCurrent = rawCurrent.trim();
  if (trimmedCurrent && !options.some((item) => item.value === rawCurrent)) {
    const concise = stripRegistryHostPrefix(trimmedCurrent) || trimmedCurrent;
    const collides = options.some((item) => item.label === concise);
    options.unshift({
      label: collides ? trimmedCurrent : concise,
      value: rawCurrent,
    });
  }

  return options;
}
