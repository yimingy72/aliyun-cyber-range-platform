import { TeachingImportDetailScreen } from '@/components/admin/teaching-imports-screen';
export default async function TeachingImportDetailPage({ params }: { params: Promise<{ batchId: string }> }) {
  return <TeachingImportDetailScreen batchId={(await params).batchId} />;
}
