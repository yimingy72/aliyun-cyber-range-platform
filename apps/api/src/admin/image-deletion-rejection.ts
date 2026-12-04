import { AliyunImageRpcError } from './aliyun-image-rpc';
import { TencentCloudRequestError } from './tencent-cloud-client';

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

const tencentDeleteRejections = new Set([
  'InvalidImageId.InShared',
  'InvalidImageId.Malformed',
  'InvalidParameterValue.InvalidAppIdFormat',
  'InvalidParameterValue.InvalidImageId',
  'InvalidParameterValue.InvalidImageIdIsShared',
  'InvalidParameterValue.LimitExceeded',
]);

export function isImageDeletionRejection(error: unknown) {
  if (error instanceof AliyunImageRpcError && error.action === 'DeleteImage') {
    return aliyunDeleteRejections.has(error.cloudCode ?? '');
  }
  return error instanceof TencentCloudRequestError && error.service === 'cvm' && error.action === 'DeleteImages'
    && (tencentDeleteRejections.has(error.code) || /^(UnauthorizedOperation|AuthFailure)(?:\.|$)/.test(error.code));
}
