import {
  createAdminHeaders,
  fetchImageImportSloSegments,
  signImageImportSloSegmentUrl,
} from '@/lib/admin-api';
import { readAdminSession } from '@/lib/admin-auth-storage';
import type { ImageImportUploadSession } from '@/lib/admin-types';

export type OpenStackUploadProgress = {
  percent: number;
  label: string;
  uploadedSegments?: number;
  totalSegments?: number;
};

function xhrPutBlob(input: {
  url: string;
  headers: Record<string, string>;
  body: Blob;
  onProgress?: (loaded: number, total: number) => void;
}) {
  return new Promise<void>((resolve, reject) => {
    const request = new XMLHttpRequest();
    request.open('PUT', input.url);
    Object.entries(input.headers).forEach(([k, v]) => request.setRequestHeader(k, v));
    request.upload.onprogress = (e) => { if (e.lengthComputable && input.onProgress) input.onProgress(e.loaded, e.total); };
    request.onerror = () => reject(new Error('镜像文件上传失败，请检查网络连接。'));
    request.onload = () => {
      if (request.status >= 200 && request.status < 300) { resolve(); return; }
      reject(new Error(`镜像文件上传失败（HTTP ${request.status}）。`));
    };
    request.send(input.body);
  });
}

export async function uploadOpenStackImageFile(input: {
  apiBaseUrl: string;
  token: string;
  workspaceId?: string;
  session: ImageImportUploadSession;
  file: File;
  onProgress: (progress: OpenStackUploadProgress) => void;
}) {
  const { apiBaseUrl, token, workspaceId, session, file, onProgress } = input;
  const activeToken = () => readAdminSession()?.token ?? token;
  const upload = session.upload;

  if (upload.strategy === 'swift_slo') {
    const segmentSize = upload.segmentSizeBytes ?? 64 * 1024 * 1024;
    const totalSegments = upload.segmentCount ?? Math.max(1, Math.ceil(file.size / segmentSize));
    const uploadedPartSet = new Set<number>();
    try {
      const existing = await fetchImageImportSloSegments(apiBaseUrl, activeToken(), session.job.id, workspaceId);
      for (const part of existing.uploadedParts) uploadedPartSet.add(part.partNumber);
    } catch { /* proceed with fresh upload */ }

    let uploadedBytes = 0;
    for (let partNumber = 1; partNumber <= totalSegments; partNumber += 1) {
      const start = (partNumber - 1) * segmentSize;
      const end = Math.min(file.size, start + segmentSize);
      const partLength = end - start;
      if (uploadedPartSet.has(partNumber)) {
        uploadedBytes += partLength;
        const percent = Math.min(100, Math.round((uploadedBytes / Math.max(1, file.size)) * 100));
        onProgress({ percent, label: `Swift 分段断点续传：跳过已上传分片 ${partNumber}/${totalSegments}（${percent}%）`, uploadedSegments: partNumber, totalSegments });
        continue;
      }
      const signed = await signImageImportSloSegmentUrl(apiBaseUrl, activeToken(), session.job.id, partNumber, workspaceId);
      await xhrPutBlob({
        url: signed.url, headers: signed.headers, body: file.slice(start, end),
        onProgress: (loaded) => {
          const percent = Math.min(99, Math.round(((uploadedBytes + loaded) / Math.max(1, file.size)) * 100));
          onProgress({ percent, label: `Swift 分段上传中（分片 ${partNumber}/${totalSegments}）：${percent}%`, uploadedSegments: partNumber - 1, totalSegments });
        },
      });
      uploadedBytes += partLength;
      const percent = Math.min(100, Math.round((uploadedBytes / Math.max(1, file.size)) * 100));
      onProgress({ percent, label: `Swift 分段上传（分片 ${partNumber}/${totalSegments}）：${percent}%`, uploadedSegments: partNumber, totalSegments });
    }
    return;
  }

  const streamUrl = upload.url.startsWith('http') ? upload.url : `${apiBaseUrl}${upload.url}`;
  const authHeaders = createAdminHeaders(activeToken(), workspaceId ?? null);
  const streamHeaders: Record<string, string> = {
    Authorization: authHeaders.Authorization,
    ...(authHeaders['x-cloud-workspace-id'] ? { 'x-cloud-workspace-id': authHeaders['x-cloud-workspace-id'] } : {}),
    ...upload.headers,
    'Content-Type': upload.headers['Content-Type'] || 'application/octet-stream',
  };
  await xhrPutBlob({
    url: streamUrl, headers: streamHeaders, body: file,
    onProgress: (loaded, total) => {
      const percent = Math.min(100, Math.round((loaded / Math.max(1, total)) * 100));
      onProgress({ percent, label: `流式上传到 OpenStack Glance：${percent}%` });
    },
  });
}
