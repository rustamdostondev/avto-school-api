import { ROLES } from '@common/constants';
import { ROLES_KEY } from '@common/decorators/roles.decorator';
import { IUserSession } from '@modules/auth/interfaces/auth.interface';
import {
  CanActivate,
  ExecutionContext,
  ForbiddenException,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { PrismaService } from 'src/prisma/prisma.service';

@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    private readonly prisma: PrismaService,
    private readonly reflector: Reflector,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const user: IUserSession = request.user;

    if (!user) {
      throw new UnauthorizedException('User not authenticated');
    }

    if (!user.isVerified) {
      throw new UnauthorizedException('User is not verified');
    }

    // Rol va kirish muddati tokendan emas, bazadan olinadi (tokenda rol yo'q). Foydalanuvchi
    // o'chirilsa yoki roli o'zgarsa, keyingi so'rovdayoq kuchga kiradi.
    const userData = await this.prisma.users.findUnique({
      where: { id: user.id, isDeleted: false },
      select: { role: true, accessStartAt: true, accessEndAt: true },
    });

    if (!userData) {
      throw new UnauthorizedException('User not found');
    }

    user.role = userData.role;

    // Check user access period (skip for admin and super_admin)
    if (userData.role === ROLES.USER) {
      this.checkUserAccessPeriod(userData.accessStartAt, userData.accessEndAt);
    }

    // @Roles(...) bilan belgilangan endpointlar (admin paneli API'lari)
    const allowedRoles = this.reflector.getAllAndOverride<string[] | undefined>(ROLES_KEY, [
      context.getHandler(),
      context.getClass(),
    ]);

    if (allowedRoles?.length && !allowedRoles.includes(userData.role)) {
      throw new ForbiddenException('You do not have permission to perform this action');
    }

    return true;
  }

  /**
   * User kirish muddatini tekshirish
   */
  private checkUserAccessPeriod(accessStartAt: Date | null, accessEndAt: Date | null): void {
    const currentTime = new Date();

    // Agar hech qanday cheklov yo'q bo'lsa, ruxsat berish
    if (!accessStartAt && !accessEndAt) {
      return;
    }

    // Kirish vaqti tekshiruvi
    const hasStartAccess = !accessStartAt || currentTime >= accessStartAt;
    const hasEndAccess = !accessEndAt || currentTime <= accessEndAt;

    if (!hasStartAccess) {
      const daysUntilStart = Math.ceil(
        (accessStartAt!.getTime() - currentTime.getTime()) / (1000 * 60 * 60 * 24),
      );
      throw new UnauthorizedException(
        `Access not yet available. Access will start in ${daysUntilStart} days.`,
      );
    }

    if (!hasEndAccess) {
      throw new UnauthorizedException('Access period has expired. Please contact administrator.');
    }
  }
}
