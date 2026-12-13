'use client';

import { useEffect, useState, type ReactNode, type Ref } from 'react';
import { ChevronUp, PanelRightClose } from 'lucide-react';

import { Button } from '@/components/ui/button';

export function useNodePropertyPanel() {
  const [mobile, setMobile] = useState(() => typeof window !== 'undefined' && Boolean(window.matchMedia?.('(max-width: 720px)').matches));
  const [open, setOpen] = useState(!mobile);
  useEffect(() => {
    const media = window.matchMedia?.('(max-width: 720px)');
    if (!media) return;
    const reset = () => {
      setMobile(media.matches);
      setOpen(!media.matches);
    };
    media.addEventListener('change', reset);
    return () => media.removeEventListener('change', reset);
  }, []);

  return {
    mobile,
    open,
    setOpen,
    openOnSelection() {
      if (!mobile) setOpen(true);
    },
  };
}

export function NodePropertyTrigger({ label, onOpen }: { label: string; onOpen: () => void }) {
  return <Button type="button" variant="outline" className="topology-property-trigger" onClick={onOpen}
    aria-expanded={false} aria-label={`展开节点属性 ${label}`}>
    <span className="truncate">{label}</span>
    <span className="shrink-0">节点属性</span><ChevronUp aria-hidden="true" />
  </Button>;
}

export function TopologyPropertyPanelShell({
  children,
  onClose,
  closeLabel,
  contentRef,
  kind,
}: {
  children: ReactNode;
  onClose?: () => void;
  closeLabel: string;
  contentRef?: Ref<HTMLDivElement>;
  kind: 'node' | 'region';
}) {
  return (
    <aside aria-label="属性面板" className="template-editor-panel template-property-panel" data-property-kind={kind}>
      <div className="admin-section-header template-property-panel-header">
        <h2>属性面板</h2>
        {onClose && (
          <Button aria-label={closeLabel} className="template-property-panel-close" title={closeLabel}
            onClick={onClose} type="button" variant="ghost">
            <PanelRightClose aria-hidden="true" />
          </Button>
        )}
      </div>
      <div ref={contentRef} className="template-property-shell">{children}</div>
    </aside>
  );
}
