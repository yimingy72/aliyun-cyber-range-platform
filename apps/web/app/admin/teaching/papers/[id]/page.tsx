import { PaperEditor } from '@/components/admin/theory/paper-editor';

export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  return <PaperEditor id={(await params).id} />;
}
