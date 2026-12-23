'use client';

import { AdminNotice } from './shared/admin-notice';
import React, { useRef, useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import type { RangeNodeResetPreview } from '@/lib/admin-types';
import { AdminDialog } from './shared/admin-dialog';

export function RangeNodeResetDialog({nodeName,preview,loading,pending,error,uncertain,onClose,onRetryPreview,onConfirm}:{
  nodeName:string;preview:RangeNodeResetPreview|null;loading:boolean;pending:boolean;error:string|null;uncertain:boolean;
  onClose:()=>void;onRetryPreview:()=>void;onConfirm:(name:string)=>void;
}) {
  const [name,setName]=useState('');
  const cancelRef=useRef<HTMLButtonElement>(null);
  return <AdminDialog open title="重置节点系统盘" size="standard" pending={pending} initialFocusRef={cancelRef}
    description={`重置后“${nodeName}”系统盘数据不可恢复。`}
    onOpenChange={open=>{if(!open)onClose();}}
    footer={<><Button ref={cancelRef} variant="outline" disabled={pending} onClick={onClose}>取消</Button>
      <Button variant="destructive" disabled={pending||loading||!preview||name!==preview.nodeName} onClick={()=>onConfirm(name)}>
        {pending?'正在提交…':uncertain?'核对原提交':'确认清空系统盘并重置'}
      </Button></>}>
    <div className="grid gap-4 text-sm">
      {loading?<p role="status">正在加载…</p>:null}
      {preview?<><dl className="admin-dialog-summary">
        <dt>节点 / ECS</dt><dd className="font-mono">{preview.nodeName} / {preview.instanceId}</dd>
        <dt>系统盘</dt><dd className="font-mono">{preview.systemDiskId}</dd><dt>原镜像</dt><dd className="font-mono">{preview.imageId}</dd>
        <dt>完成后电源</dt><dd>{preview.originalPowerState==='Running'?'恢复运行':'恢复关机'}</dd>
      </dl><p className="text-muted-foreground">仅重置系统盘，保留 IP、网络与{preview.dataDiskIds.length?` ${preview.dataDiskIds.length} 块数据盘`:'数据盘'}。</p>
      <label className="grid gap-2"><span>输入完整节点名称「{preview.nodeName}」确认</span>
        <Input aria-label="确认重置节点名称" autoComplete="off" value={name} disabled={pending} onChange={event=>setName(event.target.value)} /></label></>:null}
      {error?<AdminNotice tone="error" actions={!pending&&!uncertain?<Button variant="outline" size="sm" onClick={onRetryPreview}>重新核验</Button>:null}>{error}</AdminNotice>:null}
      {uncertain?<AdminNotice tone="warning">提交结果待确认，可重试核对或查看原任务。</AdminNotice>:null}
    </div>
  </AdminDialog>;
}
