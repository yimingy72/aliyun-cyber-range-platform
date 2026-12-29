'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import {
  fetchInstanceTypeAvailability,
  fetchOpenStackContainerImages,
  fetchPlatformImages,
  fetchWorkspaceOpenStackFlavors,
} from '../../../lib/admin-api';
import type {
  CloudProvider,
  InstanceTypeAvailabilitySnapshot,
  OpenStackContainerImage,
  OpenStackDiscoveryPayload,
  PlatformImageAsset,
} from '../../../lib/admin-types';
import { instanceTypeLookupError } from '@/lib/cloud-execution-policy';
import { resolvePreferredInstanceTypes } from '../../../lib/instance-type-catalog';
import type { EcsTemplateNode, ScenarioGraphEdge, TemplateNode } from '../../../lib/scenario-graph';

export function useTopologyCloudResources({
  apiBaseUrl,
  token,
  sessionReady,
  sessionKey,
  workspaceId,
  provider,
  regionId,
  canReadImages,
  canReadMineImages,
  canQueryAvailability,
  selectedEcsNode,
  onImagesError,
}: {
  apiBaseUrl: string;
  token: string | null | undefined;
  sessionReady: boolean;
  sessionKey: string;
  workspaceId?: string | null;
  provider: CloudProvider;
  regionId?: string;
  canReadImages: boolean;
  canReadMineImages: boolean;
  canQueryAvailability: boolean;
  selectedEcsNode: EcsTemplateNode | null;
  onImagesError?: (message: string) => void;
}) {
  const [platformImageAssets, setPlatformImageAssets] = useState<PlatformImageAsset[]>([]);
  const [openStackFlavors, setOpenStackFlavors] = useState<OpenStackDiscoveryPayload['flavors']>([]);
  const [openStackContainerImages, setOpenStackContainerImages] = useState<OpenStackContainerImage[]>([]);
  const [instanceTypeAvailability, setInstanceTypeAvailability] = useState<InstanceTypeAvailabilitySnapshot | null>(null);

  const tokenRef = useRef(token);
  tokenRef.current = token;
  const onImagesErrorRef = useRef(onImagesError);
  onImagesErrorRef.current = onImagesError;
  const availabilityReqRef = useRef(0);

  useEffect(() => {
    const activeToken = tokenRef.current;
    if (!activeToken || provider !== 'openstack') return;
    let live = true;
    void fetchWorkspaceOpenStackFlavors(apiBaseUrl, activeToken, regionId, workspaceId ?? undefined)
      .then((items) => { if (live) setOpenStackFlavors(items); })
      .catch(() => undefined);
    void fetchOpenStackContainerImages(apiBaseUrl, activeToken)
      .then((res) => { if (live) setOpenStackContainerImages(res.items ?? []); })
      .catch(() => undefined);
    return () => { live = false; };
  }, [apiBaseUrl, sessionKey, provider, regionId, workspaceId]);

  useEffect(() => {
    setPlatformImageAssets([]);
    const activeToken = tokenRef.current;
    if (!sessionReady || !activeToken || !canReadImages) return;
    let isActive = true;
    queueMicrotask(async () => {
      if (!isActive) return;
      try {
        const { items } = await fetchPlatformImages(apiBaseUrl, activeToken, canReadMineImages ? 'selectable' : 'platform');
        if (isActive) setPlatformImageAssets(items.filter((item) => item.enabled));
      } catch (error) {
        if (isActive) onImagesErrorRef.current?.(error instanceof Error ? error.message : '平台镜像加载失败');
      }
    });
    return () => { isActive = false; };
  }, [apiBaseUrl, sessionReady, sessionKey, workspaceId, canReadImages, canReadMineImages]);

  useEffect(() => {
    if (!canQueryAvailability || !selectedEcsNode) {
      setInstanceTypeAvailability(null);
      return;
    }
    const activeToken = tokenRef.current;
    if (!sessionReady || !activeToken) return;
    const cpu = Number(selectedEcsNode.cpu ?? 0);
    const memory = Number(selectedEcsNode.memory ?? 0);
    if (!Number.isInteger(cpu) || cpu <= 0 || !Number.isInteger(memory) || memory <= 0) {
      setInstanceTypeAvailability(null);
      return;
    }
    let isActive = true;
    const reqId = ++availabilityReqRef.current;
    fetchInstanceTypeAvailability(apiBaseUrl, activeToken, cpu, memory, selectedEcsNode.platformImageAssetId)
      .then((payload) => {
        if (!isActive || reqId !== availabilityReqRef.current) return;
        setInstanceTypeAvailability(
          provider === 'alibaba_cloud' && resolvePreferredInstanceTypes(cpu, memory).length === 0
            ? { ...payload, warning: '创建编排时将按原始 CPU、内存和网卡数量精确匹配可售机型。' }
            : payload,
        );
      })
      .catch((error) => {
        if (!isActive || reqId !== availabilityReqRef.current) return;
        setInstanceTypeAvailability({
          cpu, memory, regionId: '', zoneId: '', exactAvailable: false, matches: [], warning: instanceTypeLookupError(error),
        });
      });
    return () => { isActive = false; };
  }, [apiBaseUrl, selectedEcsNode, sessionReady, sessionKey, workspaceId, canQueryAvailability, provider]);

  return { platformImageAssets, openStackFlavors, openStackContainerImages, instanceTypeAvailability };
}

export function useLinkedSwitchIdsByHostId(nodes: TemplateNode[], edges: ScenarioGraphEdge[]) {
  return useMemo(() => {
    const nodeById = new Map(nodes.map((node) => [node.id, node]));
    const nextMap: Record<string, string[]> = {};
    for (const edge of edges) {
      const source = nodeById.get(edge.fromNodeId);
      const target = nodeById.get(edge.toNodeId);
      if (source?.kind === 'switch' && target?.kind === 'ecs') {
        nextMap[target.id] = [...(nextMap[target.id] ?? []), source.id];
      }
    }
    return nextMap;
  }, [edges, nodes]);
}
