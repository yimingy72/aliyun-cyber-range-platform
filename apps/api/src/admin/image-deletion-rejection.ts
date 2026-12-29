import { AliyunImageRpcError } from './aliyun-image-rpc';
import { OpenStackRequestError } from './openstack-client';

const aliyunDeleteRejections = new Set([
  'OperationDenied',
  'Forbidden.RAM',
  'InvalidAccessKeyId.NotFound',
  'SignatureDoesNotMatch',
  'ImageUsingByInstance',
  'ImageUseShared',
  'OperationDenied.ImageCopying',
  'ImageIsImporting',
  'ImageIsExporting',
  'ImageIsPublic',
]);

export function isImageDeletionRejection(error: unknown) {
  if (error instanceof AliyunImageRpcError && error.action === 'DeleteImage') {
    return aliyunDeleteRejections.has(error.cloudCode ?? '');
  }
  return (
    error instanceof OpenStackRequestError &&
    error.service === 'image' &&
    error.operation === 'deleteImage' &&
    (error.status === 400 || error.status === 403 || error.status === 409)
  );
}
