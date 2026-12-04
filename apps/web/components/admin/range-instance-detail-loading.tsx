'use client';

import './template-editor/topology-workbench.css';
import { AdminRoutePlaceholder } from './shared/content-activity';

export function RangeInstanceTopologyLoading() {
  return <section className="range-instance-topology-grid" data-testid="range-topology-placeholder" aria-busy="true">
    <div className="topology-flow-workbench range-instance-topology-placeholder" aria-hidden="true" />
    <aside className="template-editor-panel template-property-panel" aria-hidden="true">
      <div className="admin-section-header template-property-panel-header"><h2>属性面板</h2></div>
    </aside>
  </section>;
}

export function RangeInstanceDetailLoading() {
  return <AdminRoutePlaceholder label="正在加载实例详情" />;
}
