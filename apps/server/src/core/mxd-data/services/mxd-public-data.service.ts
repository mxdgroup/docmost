import { Injectable, NotFoundException } from '@nestjs/common';
import { ShareRepo } from '@docmost/db/repos/share/share.repo';
import { PageRepo } from '@docmost/db/repos/page/page.repo';
import { PagePermissionRepo } from '@docmost/db/repos/page/page-permission.repo';
import { MxdTableRepo } from '@docmost/db/repos/mxd-data/mxd-table.repo';
import { MxdFieldRepo } from '@docmost/db/repos/mxd-data/mxd-field.repo';
import { MxdViewRepo } from '@docmost/db/repos/mxd-data/mxd-view.repo';
import {
  MxdRecordPage,
  MxdRecordRepo,
} from '@docmost/db/repos/mxd-data/mxd-record.repo';
import { MxdTable } from '@docmost/db/types/entity.types';
import { MxdContext } from '../mxd-context';
import { MxdComputeService } from './mxd-compute.service';
import { ViewConfig, sanitizeViewConfig } from '../views/view-config';
import { compileFilter, orderBySpecs } from '../views/filter-compiler';

const RECORD_LIST_MAX = 200;
const RECORD_LIST_DEFAULT = 50;

// MXD data platform — PUBLIC (anonymous) read access to an embedded table on a
// public share. Authorization is the SHARE itself: a table is readable only if
// its home page is live, unrestricted, and within the share's scope (the shared
// page, or an unrestricted descendant if includeSubPages). This is READ-ONLY.
@Injectable()
export class MxdPublicDataService {
  constructor(
    private readonly shareRepo: ShareRepo,
    private readonly tableRepo: MxdTableRepo,
    private readonly fieldRepo: MxdFieldRepo,
    private readonly viewRepo: MxdViewRepo,
    private readonly recordRepo: MxdRecordRepo,
    private readonly compute: MxdComputeService,
    private readonly pageRepo: PageRepo,
    private readonly pagePermissionRepo: PagePermissionRepo,
  ) {}

  // Resolve a (shareKey, tableId) to a table the share grants read to, or 404.
  private async resolve(
    shareKey: string,
    tableId: string,
    workspaceId?: string,
  ): Promise<MxdTable> {
    const share = await this.shareRepo.findById(shareKey);
    if (!share || share.deletedAt || !share.pageId) {
      throw new NotFoundException('Not found');
    }
    if (workspaceId && share.workspaceId !== workspaceId) {
      throw new NotFoundException('Not found');
    }
    // Respect the workspace/space public-sharing kill switch.
    const allowed = await this.shareRepo.isSharingAllowed(
      share.workspaceId,
      share.spaceId,
    );
    if (!allowed) throw new NotFoundException('Not found');

    const shareRoot = await this.pageRepo.findById(share.pageId);
    if (
      !shareRoot ||
      shareRoot.deletedAt ||
      shareRoot.workspaceId !== share.workspaceId
    ) {
      throw new NotFoundException('Not found');
    }

    const table = await this.tableRepo.findById(share.workspaceId, tableId);
    if (!table || !table.pageId) throw new NotFoundException('Not found');

    const tablePage =
      table.pageId === share.pageId
        ? shareRoot
        : await this.pageRepo.findById(table.pageId);
    if (
      !tablePage ||
      tablePage.deletedAt ||
      tablePage.workspaceId !== share.workspaceId
    ) {
      throw new NotFoundException('Not found');
    }

    const withinScope = await this.shareRepo.isPageWithinShareScope(
      { pageId: share.pageId, includeSubPages: share.includeSubPages },
      table.pageId,
    );
    if (!withinScope) throw new NotFoundException('Not found');

    const restricted =
      await this.pagePermissionRepo.hasRestrictedAncestor(table.pageId);
    if (restricted) throw new NotFoundException('Not found');

    return table;
  }

  // An anonymous read context scoped to the share's workspace. userId is null, so
  // any cross-table authorization (in compute) fails closed → no leak.
  private anonCtx(table: MxdTable): MxdContext {
    return { workspaceId: table.workspaceId, userId: null };
  }

  async getTable(
    shareKey: string,
    tableId: string,
    workspaceId?: string,
  ): Promise<MxdTable> {
    return this.resolve(shareKey, tableId, workspaceId);
  }

  async listFields(shareKey: string, tableId: string, workspaceId?: string) {
    const table = await this.resolve(shareKey, tableId, workspaceId);
    const fields = await this.fieldRepo.listByTable(table.workspaceId, tableId);
    // Strip internal button action definitions on public read-only shares.
    return fields.map((f) => {
      if (f.type === 'button' && f.config && typeof f.config === 'object') {
        const { actions: _actions, ...rest } = f.config as Record<string, any>;
        return { ...f, config: rest };
      }
      return f;
    });
  }

  async listViews(shareKey: string, tableId: string, workspaceId?: string) {
    const table = await this.resolve(shareKey, tableId, workspaceId);
    return this.viewRepo.listByTable(table.workspaceId, tableId);
  }

  async queryRecords(
    shareKey: string,
    tableId: string,
    opts: { viewId?: string; limit?: number; offset?: number },
    workspaceId?: string,
  ): Promise<MxdRecordPage> {
    const table = await this.resolve(shareKey, tableId, workspaceId);
    const ctx = this.anonCtx(table);
    const fields = await this.fieldRepo.listByTable(table.workspaceId, tableId);
    const fieldsById = new Map(fields.map((f) => [f.id, f]));

    // Only a STORED view's (sanitized) config is honored publicly — no arbitrary
    // inline filter/sort from an anonymous caller.
    let config: ViewConfig = {};
    if (opts.viewId) {
      const view = await this.viewRepo.findById(
        table.workspaceId,
        tableId,
        opts.viewId,
      );
      if (view) config = sanitizeViewConfig(fields, (view.config ?? {}) as ViewConfig);
    }

    const where = config.filter ? compileFilter(fieldsById, config.filter) : null;
    const order = orderBySpecs(fieldsById, config.sorts ?? []);
    const limit = Math.min(
      Math.max(1, opts.limit ?? RECORD_LIST_DEFAULT),
      RECORD_LIST_MAX,
    );
    const offset = Math.max(0, opts.offset ?? 0);
    const page = await this.recordRepo.queryView(
      table.workspaceId,
      tableId,
      where,
      order,
      limit,
      offset,
    );
    page.items = await this.compute.enrich(ctx, fields, page.items);

    // Honor view visibleFields so hidden columns are never leaked publicly.
    if (Array.isArray(config.visibleFields) && config.visibleFields.length > 0) {
      const visible = new Set(config.visibleFields);
      page.items = page.items.map((item) => {
        const src = (item.data as Record<string, unknown>) ?? {};
        const filtered: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(src)) {
          if (visible.has(k)) filtered[k] = v;
        }
        return { ...item, data: filtered as any };
      });
    }

    return page;
  }
}
