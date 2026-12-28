'use client';

import { ContentActivity } from '@/components/admin/shared/content-activity';
import { useId, useRef, useState } from 'react';
import { ChevronDown, Search } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cloudRegionLabel } from '@/lib/cloud-region-label';
import { Input } from '@/components/ui/input';
import { AdminDialog } from '../shared/admin-dialog';
import { contentApi, type TeachingImage, type TeachingTemplate, type TeachingTemplateVersion } from './content-model';
import { dateLabel, ErrorMessage, Field, Paging, RecordsTable, useTheoryRead, type PageData, type useTheoryRequest } from './workspace';
import styles from './content-catalog.module.css';

type DraftNode = { key: string; ports: string };
type Source = {
  image: TeachingImage | null;
  template: TeachingTemplate | null;
  ports: string;
  visibleNodes: DraftNode[];
};
type Props = Source & {
  canSelectImage: boolean;
  canSelectTemplate: boolean;
  request: ReturnType<typeof useTheoryRequest>['request'];
  onConfirm: (value: Source, reselectedImage: boolean) => void;
};
export function parseDisplayPorts(text: string): number[] | null {
  if (!text.trim()) return [];
  const fields = text.trim().split(/[,，\s]+/);
  const ports = fields.map(Number);
  return fields.every((field) => /^\d+$/.test(field)) &&
    ports.every((port) => port >= 1 && port <= 65535) &&
    new Set(ports).size === ports.length
    ? ports
    : null;
}
export function PracticalSourceField(props: Props) {
  const [open, setOpen] = useState(false);
  const triggerId = useId();
  const source = props.image ?? props.template;
  return (
    <div className={styles.resourceField}>
      <strong className={styles.fieldTitle}>实操环境</strong>
      <Button
        type="button"
        id={triggerId}
        aria-label="选择实操环境"
        aria-haspopup="dialog"
        variant="outline"
        className="min-w-0 justify-between"
        disabled={!props.canSelectImage && !props.canSelectTemplate}
        onClick={() => setOpen(true)}
      >
        <span className={styles.sourceSelection}>
          {source && <span>{props.image ? '平台镜像' : '平台编排拓扑'}</span>}
          <span className="truncate" title={source?.name}>{source?.name ?? '选择平台镜像或编排拓扑'}</span>
          {props.image?.regionId && <span title={props.image.regionId}>{cloudRegionLabel(props.image.regionId)}</span>}
        </span>
        <ChevronDown aria-hidden="true" className="shrink-0" />
      </Button>
      {!props.canSelectImage && props.image && props.ports && <span className="text-sm">展示端口 {props.ports}</span>}
      {!props.canSelectTemplate &&
        props.template &&
        props.visibleNodes.map((node) => (
          <span key={node.key} className="text-sm">
            {props.template!.nodes.find((n) => n.key === node.key)?.name}
            {node.ports && ` · ${node.ports}`}
          </span>
        ))}
      {open && <SourceDialog {...props} triggerId={triggerId} close={() => setOpen(false)} />}
    </div>
  );
}
function SourceDialog({
  image,
  template,
  ports,
  visibleNodes,
  canSelectImage,
  canSelectTemplate,
  request,
  onConfirm,
  close,
  triggerId,
}: Props & { close: () => void; triggerId: string }) {
  const [kind, setKind] = useState<'image' | 'template'>(
    canSelectTemplate && (template || !canSelectImage) ? 'template' : 'image',
  );
  const [draft, setDraft] = useState<Source>({ image, template, ports, visibleNodes });
  const [candidate, selectCandidate] = useState<TeachingTemplateVersion | null>(null);
  const [pickedImage, setPickedImage] = useState(false);
  const searchInput = useRef<HTMLInputElement>(null);
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [error, setError] = useState('');
  const query = new URLSearchParams({ search, page: String(page), pageSize: '10' });
  const images = useTheoryRead<PageData<TeachingImage>>(
    request,
    kind === 'image' && canSelectImage ? `${contentApi}/image-candidates?${query}` : null,
  );
  const templates = useTheoryRead<PageData<TeachingTemplateVersion>>(
    request,
    kind === 'template' && canSelectTemplate ? `${contentApi}/template-candidates?${query}` : null,
  );
  const details = useTheoryRead<TeachingTemplate>(
    request,
    candidate && canSelectTemplate
      ? `${contentApi}/template-candidates/${encodeURIComponent(candidate.id)}?${new URLSearchParams({ versionId: candidate.versionId })}`
      : null,
  );
  const list = kind === 'image' ? images : templates;
  const noun = kind === 'image' ? '平台镜像' : '平台编排拓扑';
  const ready =
    candidate && details.data?.id === candidate.id && details.data.versionId === candidate.versionId
      ? details.data
      : null;
  const shown = candidate ? ready : draft.template;
  function switchKind(next: typeof kind) {
    if (next === kind) return;
    setKind(next);
    setSearch('');
    if (searchInput.current) searchInput.current.value = '';
    setPage(1);
    setError('');
  }
  function confirm() {
    if (candidate && !ready) return;
    if (
      (draft.image && !parseDisplayPorts(draft.ports)) ||
      draft.visibleNodes.some((node) => !parseDisplayPorts(node.ports))
    ) {
      setError('端口须为 1 至 65535 之间的不重复整数。');
      return;
    }
    const unchanged =
      !pickedImage &&
      (draft.image?.id ?? null) === (image?.id ?? null) &&
      (shown?.versionId ?? null) === (template?.versionId ?? null) &&
      draft.ports === ports &&
      JSON.stringify(draft.visibleNodes) === JSON.stringify(visibleNodes);
    if (!unchanged) {
      onConfirm({ ...draft, template: shown }, pickedImage);
    }
    close();
  }
  const canClear = draft.image ? canSelectImage : canSelectTemplate;
  return (
    <AdminDialog
      open
      title="选择实操环境"
      size="wide"
      className={styles.sourceDialog}
      initialFocusRef={searchInput}
      returnFocusId={triggerId}
      onOpenChange={(v) => { if (!v) close(); }}
      footer={<>
        <Button type="button" variant="outline" onClick={close}>取消</Button>
        <Button type="button" disabled={!!candidate && !ready} onClick={confirm}>确认选择</Button>
      </>}
    >
      <div className={styles.sourceLayout}>
        <div className={styles.sourceDirectory}>
          <div className={styles.sourceToolbar}>
            <div role="group" aria-label="环境类型" data-cel-view-buttons="" className="flex flex-wrap gap-1">
              {canSelectImage && <Button type="button" size="sm" variant={kind === 'image' ? 'secondary' : 'ghost'}
                aria-pressed={kind === 'image'} onClick={() => switchKind('image')}>平台镜像</Button>}
              {canSelectTemplate && <Button type="button" size="sm" variant={kind === 'template' ? 'secondary' : 'ghost'}
                aria-pressed={kind === 'template'} onClick={() => switchKind('template')}>平台编排拓扑</Button>}
            </div>
            <form role="search" className={styles.sourceSearch} onSubmit={event => {
              event.preventDefault();
              setSearch(searchInput.current?.value.trim() ?? '');
              setPage(1);
            }}>
              <Search aria-hidden="true" />
              <Input ref={searchInput} type="search" aria-label={`搜索${noun}`} placeholder={`搜索${noun}`} enterKeyHint="search" maxLength={160} />
            </form>
          </div>
          <RecordsTable<TeachingImage | TeachingTemplateVersion> label={`可选${noun}`}
            rows={list.data?.items} error={list.error} retry={list.retry}
            empty={search ? `没有匹配的${noun}。` : `暂无可用${noun}。`}
            footer={<Paging label="候选靶场资源分页" page={page} pageSize={10} total={list.data?.total}
              isPending={!list.data && !list.error} onPageSelect={setPage} />}
            id={item => 'versionId' in item ? item.versionId : item.id}
            columns={kind === 'template' ? [
              { id: 'name', label: '名称', width: '62%', minWidth: '10rem', priority: 'primary' },
              { id: 'publishedAt', label: '发布时间', width: '38%', minWidth: '9.5rem', priority: 'primary', align: 'left' },
            ] : [
              { id: 'name', label: '名称', width: '68%', minWidth: '10rem', priority: 'primary' },
              { id: 'region', label: '区域', width: '32%', minWidth: '8rem', priority: 'primary', align: 'left' },
            ]}
            cell={(item, column) => {
              if ('versionId' in item) {
                if (column === 'publishedAt') return <span className="font-mono tabular-nums">{dateLabel(item.publishedAt)}</span>;
                const current = (candidate ?? draft.template)?.versionId === item.versionId;
                const different = template?.id === item.id && template.versionId !== item.versionId;
                return <button type="button" className={styles.sourceCandidate} title={item.name} aria-pressed={current}
                  aria-label={[item.name, item.version, different && '与已选版本不同'].filter(Boolean).join(' ')}
                  onClick={() => {
                    selectCandidate(item);
                    setPickedImage(false);
                    setError('');
                    setDraft({ image: null, template: null, ports: '', visibleNodes: current ? draft.visibleNodes : [] });
                  }}>
                  <span>{item.name}</span>{item.version && <span>{item.version}</span>}
                </button>;
              }
              if (column === 'region') return <span title={item.regionId}>{cloudRegionLabel(item.regionId)}</span>;
              return <button type="button" className={styles.sourceCandidate} title={item.name} aria-label={[item.name, item.regionId && cloudRegionLabel(item.regionId)].filter(Boolean).join(' ')} aria-pressed={draft.image?.id === item.id}
                onClick={() => {
                  selectCandidate(null);
                  setPickedImage(true);
                  setError('');
                  setDraft({ image: item, template: null, visibleNodes: [], ports: draft.image ? draft.ports : '' });
                }}><span>{item.name}</span></button>;
            }} />
        </div>
        <section className={styles.sourceDetails} aria-label="展示设置">
          <h3>展示设置</h3>
          {candidate && !ready && <ErrorMessage message={details.error} retry={details.retry} />}
          {candidate && !ready && !details.error && (details.data ? <p role="status">候选版本已变更，请重新选择。</p> : <ContentActivity label="正在读取拓扑" />)}
          {!candidate && !draft.image && !shown && <p>选择资源后，可设置学员题面显示的端口和节点。</p>}
          {(draft.image || shown) && <div className={styles.sourceDetailsTitle}>
            <strong>{draft.image?.name ?? shown?.name}</strong>
            {draft.image?.regionId && <span title={draft.image.regionId}>{cloudRegionLabel(draft.image.regionId)}</span>}
            {canClear && <Button type="button" size="sm" variant="ghost" onClick={() => {
              selectCandidate(null);
              setDraft({ image: null, template: null, ports: '', visibleNodes: [] });
              setPickedImage(false);
              setError('');
            }}>移除环境</Button>}
          </div>}
          {draft.image && <Field label="题面展示端口">
            <Input readOnly={!canSelectImage} value={draft.ports} className="font-mono" placeholder="例如 80, 443"
              onChange={event => setDraft({ ...draft, ports: event.target.value })} />
          </Field>}
          {shown && <fieldset className={styles.sourceNodes}>
            <legend>题面展示节点</legend>
            {shown.nodes.map(node => {
              const active = draft.visibleNodes.find(item => item.key === node.key);
              return <div key={node.key}>
                <label>
                  <input type="checkbox" disabled={!canSelectTemplate} checked={!!active}
                    onChange={event => setDraft({ ...draft, visibleNodes: event.target.checked
                      ? [...draft.visibleNodes, { key: node.key, ports: '' }]
                      : draft.visibleNodes.filter(item => item.key !== node.key) })} />
                  <span>{node.name}</span>
                </label>
                {active && <Input readOnly={!canSelectTemplate} aria-label={`${node.name}展示端口`} className="font-mono"
                  placeholder="端口（可选）" value={active.ports}
                  onChange={event => setDraft({ ...draft, visibleNodes: draft.visibleNodes.map(item =>
                    item.key === node.key ? { ...item, ports: event.target.value } : item) })} />}
              </div>;
            })}
          </fieldset>}
          <ErrorMessage message={error} />
        </section>
      </div>
    </AdminDialog>
  );
}
