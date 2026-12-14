// MXD (plan Unit 8): AGPL management surface over the page-permission
// plumbing that already ships in core. Implemented from
// PAGE-PERMISSIONS-BEHAVIOR.md (clean-room — EE sources not consulted).
import {
  BadRequestException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Page, User } from '@docmost/db/types/entity.types';
import { PagePermissionRepo } from '@docmost/db/repos/page/page-permission.repo';
import { UserRepo } from '@docmost/db/repos/user/user.repo';
import { GroupRepo } from '@docmost/db/repos/group/group.repo';
import { EventEmitter2 } from '@nestjs/event-emitter';
import SpaceAbilityFactory from '../../casl/abilities/space-ability.factory';
import {
  SpaceCaslAction,
  SpaceCaslSubject,
} from '../../casl/interfaces/space-ability.type';
import { PageAccessLevel } from '../../../common/helpers/types/permission';
import { PageAccessService } from './page-access.service';
import { PaginationOptions } from '@docmost/db/pagination/pagination-options';
import { InjectKysely } from 'nestjs-kysely';
import { KyselyDB, KyselyTransaction } from '@docmost/db/types/kysely.types';
import { executeTx } from '@docmost/db/utils';

export enum PagePermissionRole {
  WRITER = 'writer',
  READER = 'reader',
}

@Injectable()
export class PageAccessManagementService {
  constructor(
    private readonly pagePermissionRepo: PagePermissionRepo,
    private readonly spaceAbility: SpaceAbilityFactory,
    private readonly pageAccessService: PageAccessService,
    @InjectKysely() private readonly db: KyselyDB,
    private readonly eventEmitter?: EventEmitter2,
    private readonly userRepo?: UserRepo,
    private readonly groupRepo?: GroupRepo,
  ) {}

  // Behavior 8: actor must be a current space member. Space admins always
  // manage; otherwise the actor must be a writer-level member of the page's
  // effective restriction.
  private async assertCanManage(page: Page, user: User): Promise<void> {
    const ability = await this.spaceAbility.createForUser(user, page.spaceId);
    if (ability.can(SpaceCaslAction.Manage, SpaceCaslSubject.Settings)) {
      return;
    }
    if (ability.cannot(SpaceCaslAction.Read, SpaceCaslSubject.Page)) {
      throw new ForbiddenException(
        'Only space admins or page editors can manage page permissions',
      );
    }
    const level = await this.pagePermissionRepo.getUserPageAccessLevel(
      user.id,
      page.id,
    );
    if (!level.hasAnyRestriction || !level.canEdit) {
      throw new ForbiddenException(
        'Only space admins or page editors can manage page permissions',
      );
    }
  }

  // Behavior 1: restrict; idempotent; seeds the actor as writer.
  // Returns { changed } so the caller only audits a real state change.
  async restrict(page: Page, user: User, workspaceId: string) {
    // Pre-restriction the page has no member list — actor needs page edit
    // rights under the CURRENT rules (space-level, or inherited restriction).
    await this.pageAccessService.validateCanEdit(page, user);

    const existing = await this.pagePermissionRepo.findPageAccessByPageId(
      page.id,
    );
    if (existing) return { pageAccess: existing, changed: false };

    // The access row and its seed writer are one atomic act: a failure between
    // them would strand a restricted page with zero members (locked out for
    // everyone but a space admin). Wrap both in a single transaction so the
    // ">=1 writer from birth" invariant can never be half-applied.
    const pageAccess = await executeTx(this.db, async (trx) => {
      const created = await this.pagePermissionRepo.insertPageAccess(
        {
          pageId: page.id,
          spaceId: page.spaceId,
          workspaceId,
          accessLevel: PageAccessLevel.RESTRICTED,
          creatorId: user.id,
        },
        trx,
      );
      await this.pagePermissionRepo.insertPagePermissions(
        [
          {
            pageAccessId: created.id,
            userId: user.id,
            role: PagePermissionRole.WRITER,
            addedById: user.id,
          },
        ],
        trx,
      );
      return created;
    });
    // Immediately invalidate space restriction WS cache and disconnect any
    // active public share / unauthorized member collab sessions on this subtree.
    this.eventEmitter?.emit('ws.invalidate-restriction-cache', {
      spaceId: page.spaceId,
    });
    this.eventEmitter?.emit('collab.revoke-page-shares', {
      pageId: page.id,
      includeDescendants: true,
    });
    this.eventEmitter?.emit('collab.revoke-member-sessions', {
      pageId: page.id,
      includeDescendants: true,
      exceptUserId: user.id,
    });
    return { pageAccess, changed: true };
  }

  // Behavior 2: open; idempotent; members cascade with the access row.
  // Returns { changed } so the caller only audits a real state change.
  async open(page: Page, user: User) {
    const existing = await this.pagePermissionRepo.findPageAccessByPageId(
      page.id,
    );
    if (!existing) return { changed: false };
    await this.assertCanManage(page, user);
    await this.pagePermissionRepo.deletePageAccess(page.id);
    this.eventEmitter?.emit('ws.invalidate-restriction-cache', {
      spaceId: page.spaceId,
    });
    return { changed: true };
  }

  // Behavior 3: any user who can access the page may list members.
  async listMembers(page: Page, user: User, pagination: PaginationOptions) {
    await this.pageAccessService.validateCanView(page, user);
    const access = await this.requireAccessRow(page);
    return this.pagePermissionRepo.getPagePermissionsPaginated(
      access.id,
      pagination,
    );
  }

  // Behavior 4: add users/groups; duplicate adds become role updates.
  async addMembers(
    page: Page,
    user: User,
    dto: { userIds?: string[]; groupIds?: string[]; role: string },
  ) {
    await this.assertCanManage(page, user);
    const access = await this.requireAccessRow(page);
    const role = this.normalizeRole(dto.role);

    const uniqueUserIds = Array.from(new Set(dto.userIds ?? []));
    const uniqueGroupIds = Array.from(new Set(dto.groupIds ?? []));

    if (this.userRepo && uniqueUserIds.length > 0) {
      for (const targetUserId of uniqueUserIds) {
        const target = await this.userRepo.findById(
          targetUserId,
          page.workspaceId,
        );
        if (!target || target.deletedAt || target.deactivatedAt) {
          throw new BadRequestException(
            'One or more users do not belong to this workspace',
          );
        }
      }
    }
    if (this.groupRepo && uniqueGroupIds.length > 0) {
      for (const targetGroupId of uniqueGroupIds) {
        const group = await this.groupRepo.findById(
          targetGroupId,
          page.workspaceId,
        );
        if (!group) {
          throw new BadRequestException(
            'One or more groups do not belong to this workspace',
          );
        }
      }
    }

    await executeTx(this.db, async (trx) => {
      await this.pagePermissionRepo.lockPageAccess?.(access.id, trx);

      // Preserve the ">=1 writer" invariant when addMembers downgrades existing
      // writers to reader.
      if (role === PagePermissionRole.READER) {
        let writersDowngraded = 0;
        for (const userId of uniqueUserIds) {
          const existing =
            await this.pagePermissionRepo.findPagePermissionByUserId(
              access.id,
              userId,
              trx,
            );
          if (existing?.role === PagePermissionRole.WRITER) {
            writersDowngraded++;
          }
        }
        for (const groupId of uniqueGroupIds) {
          const existing =
            await this.pagePermissionRepo.findPagePermissionByGroupId(
              access.id,
              groupId,
              trx,
            );
          if (existing?.role === PagePermissionRole.WRITER) {
            writersDowngraded++;
          }
        }
        if (writersDowngraded > 0) {
          const totalWriters =
            await this.pagePermissionRepo.countWritersByPageAccessId(
              access.id,
              { trx },
            );
          if (totalWriters - writersDowngraded < 1) {
            throw new BadRequestException(
              'A restricted page must keep at least one member who can edit',
            );
          }
        }
      }

      for (const userId of uniqueUserIds) {
        const existing =
          await this.pagePermissionRepo.findPagePermissionByUserId(
            access.id,
            userId,
            trx,
          );
        if (existing) {
          await this.pagePermissionRepo.updatePagePermissionRole(
            access.id,
            role,
            { userId },
            trx,
          );
        } else {
          await this.pagePermissionRepo.insertPagePermissions(
            [{ pageAccessId: access.id, userId, role, addedById: user.id }],
            trx,
          );
        }
      }
      for (const groupId of uniqueGroupIds) {
        const existing =
          await this.pagePermissionRepo.findPagePermissionByGroupId(
            access.id,
            groupId,
            trx,
          );
        if (existing) {
          await this.pagePermissionRepo.updatePagePermissionRole(
            access.id,
            role,
            { groupId },
            trx,
          );
        } else {
          await this.pagePermissionRepo.insertPagePermissions(
            [{ pageAccessId: access.id, groupId, role, addedById: user.id }],
            trx,
          );
        }
      }
    });
  }

  // Behavior 5: role change; the last writer can never be demoted.
  async updateRole(
    page: Page,
    user: User,
    dto: { userId?: string; groupId?: string; role: string },
  ) {
    await this.assertCanManage(page, user);
    const access = await this.requireAccessRow(page);
    const role = this.normalizeRole(dto.role);
    this.assertExactlyOneTarget(dto);

    await executeTx(this.db, async (trx) => {
      await this.pagePermissionRepo.lockPageAccess?.(access.id, trx);
      if (role === PagePermissionRole.READER) {
        await this.assertNotLastWriter(access.id, dto, trx);
      }
      await this.pagePermissionRepo.updatePagePermissionRole(
        access.id,
        role,
        {
          userId: dto.userId,
          groupId: dto.groupId,
        },
        trx,
      );
    });
    if (role === PagePermissionRole.READER) {
      this.eventEmitter?.emit('collab.revoke-member-sessions', {
        pageId: page.id,
        includeDescendants: true,
        userId: dto.userId,
      });
    }
  }

  // Behavior 6: removal; the last writer can never be removed. Self-removal
  // (walk-away) is allowed without manage rights — except for the last writer —
  // provided the caller currently has access to the page (blocks restriction
  // oracle probes by unauthorized users).
  async removeMember(
    page: Page,
    user: User,
    dto: { userId?: string; groupId?: string },
  ) {
    this.assertExactlyOneTarget(dto);
    const isSelfRemoval = dto.userId === user.id;
    if (!isSelfRemoval) {
      await this.assertCanManage(page, user);
    } else {
      await this.pageAccessService.validateCanView(page, user);
    }
    const access = await this.requireAccessRow(page);
    await executeTx(this.db, async (trx) => {
      await this.pagePermissionRepo.lockPageAccess?.(access.id, trx);
      await this.assertNotLastWriter(access.id, dto, trx);

      if (dto.userId) {
        await this.pagePermissionRepo.deletePagePermissionByUserId(
          access.id,
          dto.userId,
          trx,
        );
      } else {
        await this.pagePermissionRepo.deletePagePermissionByGroupId(
          access.id,
          dto.groupId,
          trx,
        );
      }
    });
    this.eventEmitter?.emit('collab.revoke-member-sessions', {
      pageId: page.id,
      includeDescendants: true,
      userId: dto.userId,
    });
  }

  private async requireAccessRow(page: Page) {
    const access = await this.pagePermissionRepo.findPageAccessByPageId(
      page.id,
    );
    if (!access) {
      throw new NotFoundException('Page is not restricted');
    }
    return access;
  }

  private normalizeRole(role: string): PagePermissionRole {
    if (
      role !== PagePermissionRole.WRITER &&
      role !== PagePermissionRole.READER
    ) {
      throw new BadRequestException('Invalid role');
    }
    return role;
  }

  private assertExactlyOneTarget(dto: { userId?: string; groupId?: string }) {
    if (Boolean(dto.userId) === Boolean(dto.groupId)) {
      throw new BadRequestException(
        'Provide exactly one of userId or groupId',
      );
    }
  }

  private async assertNotLastWriter(
    pageAccessId: string,
    target: { userId?: string; groupId?: string },
    trx?: KyselyTransaction,
  ) {
    const existing = target.userId
      ? await this.pagePermissionRepo.findPagePermissionByUserId(
          pageAccessId,
          target.userId,
          trx,
        )
      : await this.pagePermissionRepo.findPagePermissionByGroupId(
          pageAccessId,
          target.groupId,
          trx,
        );
    if (!existing || existing.role !== PagePermissionRole.WRITER) {
      return; // not currently a writer — cannot be the last one
    }
    const writers = await this.pagePermissionRepo.countWritersByPageAccessId(
      pageAccessId,
      { trx },
    );
    if (writers <= 1) {
      throw new BadRequestException(
        'A restricted page must keep at least one member who can edit',
      );
    }
  }
}
