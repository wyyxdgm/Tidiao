import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('@/api/projects', () => ({
  listProjects: vi.fn(async () => ({ projects: [] })),
  listVersions: vi.fn(async () => ({ versions: [] })),
  updateProject: vi.fn(async () => ({})),
}));

import { listVersions } from '@/api/projects';
import { useProjectsStore } from './projects';

/** 2026-11-19 回归: 版本数据回写 store — ProjectDetailView 建/改版本后经
 *  applyVersions 回写, 侧栏 (versionsByProject) 即时更新, 不再靠定时请求. */
describe('projects store · applyVersions / loadVersions', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    vi.mocked(listVersions).mockClear();
  });

  it('applyVersions 纯写入缓存, 不发请求', async () => {
    const store = useProjectsStore();
    store.applyVersions('p1', [{ id: 'v1', project_id: 'p1', name: 'v1.0' } as never]);
    expect(store.versionsByProject['p1']).toHaveLength(1);
    expect(listVersions).not.toHaveBeenCalled();
  });

  it('applyVersions 只覆盖目标项目, 其他项目缓存不动', () => {
    const store = useProjectsStore();
    store.applyVersions('p1', [{ id: 'v1', project_id: 'p1', name: 'v1.0' } as never]);
    store.applyVersions('p2', [{ id: 'v2', project_id: 'p2', name: 'v2.0' } as never]);
    expect(store.versionsByProject['p1']).toHaveLength(1);
    expect(store.versionsByProject['p2']).toHaveLength(1);
    store.applyVersions('p1', []); // 重建后回写空列表 → p1 清零, p2 不受牵连
    expect(store.versionsByProject['p1']).toHaveLength(0);
    expect(store.versionsByProject['p2']).toHaveLength(1);
  });

  it('loadVersions 非强制时命中缓存不重发; force 重拉并覆盖', async () => {
    const store = useProjectsStore();
    vi.mocked(listVersions).mockResolvedValueOnce({
      versions: [{ id: 'v1', project_id: 'p1', name: 'old' } as never],
    });
    await store.loadVersions('p1');
    expect(store.versionsByProject['p1']![0].name).toBe('old');
    await store.loadVersions('p1'); // 命中缓存, 不重发
    expect(listVersions).toHaveBeenCalledTimes(1);
    vi.mocked(listVersions).mockResolvedValueOnce({
      versions: [{ id: 'v1', project_id: 'p1', name: 'new' } as never],
    });
    await store.loadVersions('p1', true); // force
    expect(store.versionsByProject['p1']![0].name).toBe('new');
    expect(listVersions).toHaveBeenCalledTimes(2);
  });

  it('loadVersions 失败不清空已有缓存 (侧栏版本数不闪零)', async () => {
    const store = useProjectsStore();
    store.applyVersions('p1', [{ id: 'v1', project_id: 'p1', name: 'v1.0' } as never]);
    vi.mocked(listVersions).mockRejectedValueOnce(new Error('network'));
    await store.loadVersions('p1', true);
    expect(store.versionsByProject['p1']).toHaveLength(1);
  });
});
