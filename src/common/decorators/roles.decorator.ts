import { SetMetadata } from '@nestjs/common';
import { ROLES } from '@common/constants';

export type Role = (typeof ROLES)[keyof typeof ROLES];

export const ROLES_KEY = 'roles';

/** Admin panel kontenti (savol, javob, mavzu, bilet, fayl, tarjima): admin va super_admin */
export const STAFF_ROLES: Role[] = [ROLES.ADMIN, ROLES.SUPER_ADMIN];

/**
 * Endpointni faqat shu rollar chaqira oladi (tekshiruv: AuthGuard, rol bazadan olinadi).
 * Metodga qo'yilgani klassga qo'yilganidan ustun.
 */
export const Roles = (...roles: Role[]) => SetMetadata(ROLES_KEY, roles);

/** Klassdagi @Roles ni bekor qiladi: tizimga kirgan har qanday foydalanuvchi (o'quvchi ham) */
export const AllowAnyRole = () => SetMetadata(ROLES_KEY, []);
