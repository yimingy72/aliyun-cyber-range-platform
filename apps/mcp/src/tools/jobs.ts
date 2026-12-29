import { defineTool } from './framework';
import { provisionJobGetInputSchema } from './input-schemas';
import { resourceOutputSchema } from './output-schemas';
import type { ToolDefinition } from './tool-context';

export const jobTools: ToolDefinition[] = [
  defineTool('provision_job_get', {
    description: '查询异步开通、更新、销毁或打包任务。includeEvidence=true 返回平台记录的库存、阶段、相关作业和计费台账；includeCloudEvents=true 按原生资源 ID、冻结账号和使用区间只读查询云审计事件，可用 cloudResourceIds 选择最多20项原创建资源。查询为空或删除请求成功均不单独证明实际释放，不返回原始日志或凭据。',
    requiredScopes: ['jobs:read'],
    inputSchema: provisionJobGetInputSchema,
    outputSchema: resourceOutputSchema,
    call({ client }, args) {
      const { provisionJobId, ...options } = args as { provisionJobId: string; includeEvidence?: boolean; includeCloudEvents?: boolean; cloudResourceIds?: string[] };
      return client.getProvisionJob(provisionJobId, Object.keys(options).length ? options : undefined);
    },
  }),
];
