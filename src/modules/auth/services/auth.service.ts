import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
  Injectable,
  UnauthorizedException,
} from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import * as bcrypt from 'bcrypt';
import { v4 as uuidv4 } from 'uuid';

import {
  ILoginDto,
  IRegisterDto,
  ITokenPayload,
  ITokens,
  IUserSession,
} from '../interfaces/auth.interface';
import { JWT_CONSTANTS, ROLES } from '@common/constants';
import { IUser } from '@modules/users/interfaces/user.interface';
import { PrismaService } from 'src/prisma/prisma.service';
import { Prisma, Users } from '@prisma/client';
import { OneTimeCodeService } from './one-time-code.service';
import {
  compareTwoDate,
  dateDiff,
  encodeEmail,
  expireTime,
  USER_BLOCK_TIME_FOR_AUTH,
} from '@utils';
import { ALLOW_PUBLIC_REGISTRATION, NODE_ENV } from '@env';
import { REDIS_DURATION_2_MINS, REDIS_DURATION_MIN } from '@common/redis/durations';
import { MailService } from '@common/mail/mail.service';
import { RedisService } from '@common/redis/redis.service';
import * as moment from 'moment';

// Muvaffaqiyatsiz kirishlar cheklovi (parolni tanlab topishga qarshi). Faqat xato urinishlar
// sanaladi: bitta IP ortidagi sinfxona to'g'ri parol bilan kirsa, cheklovga tushmaydi.
const LOGIN_FAIL_WINDOW = 15 * REDIS_DURATION_MIN;
const LOGIN_MAX_FAILED_PER_ACCOUNT = 10;
const LOGIN_MAX_FAILED_PER_IP = 30;

@Injectable()
export class AuthService {
  constructor(
    private readonly jwtService: JwtService,
    private readonly prisma: PrismaService,
    private readonly oneTimeCodeService: OneTimeCodeService,
    private readonly mailService: MailService,
    private readonly redisService: RedisService,
  ) {}

  async register(registerDto: IRegisterDto) {
    // Ro'yxatdan o'tish yopiq bo'lsa, akkauntni faqat admin yaratadi. Telefon raqam
    // tasdiqlanmaydi: ochiq bo'lsa istalgan kishi istalgan raqamni egallab oladi.
    if (!ALLOW_PUBLIC_REGISTRATION) {
      throw new ForbiddenException('Registration is closed');
    }

    // Validate that either email or phoneNumber is provided
    if (!registerDto.email && !registerDto.phoneNumber) {
      throw new BadRequestException('Either email or phone number is required');
    }

    const email = registerDto.email?.toLowerCase();
    const phoneNumber = registerDto.phoneNumber;

    // Find existing user by email or phone number
    let user = await this.prisma.users.findFirst({
      where: {
        OR: [
          email ? { email, isDeleted: false } : {},
          phoneNumber ? { phoneNumber, isDeleted: false } : {},
        ].filter((condition) => Object.keys(condition).length > 0),
      },
    });

    // Mavjud akkauntga register orqali kirib bo'lmaydi: telefon bilan parolsiz token berilardi,
    // tasdiqlangan email bilan esa OTP orqali kirilardi. Bunday foydalanuvchi login qilsin.
    // Faqat tasdiqlanmagan email-akkaunt tasdiqlash kodini qayta oladi.
    if (user && (phoneNumber || user.isVerified)) {
      throw new ConflictException('User already exists, please log in');
    }

    const hashedPassword = await bcrypt.hash(registerDto.password, 10);

    let getNotExpiredOtpCode: {
      code: string;
      secondsRemaining: number;
    } | null;

    if (user) {
      getNotExpiredOtpCode = await this.oneTimeCodeService.getNotExpiredOtpCode(user.id);
    }

    if (getNotExpiredOtpCode) {
      const data = {
        code: getNotExpiredOtpCode?.code,
        status: 'otp_send',
        email: encodeEmail(email),
        seconds: getNotExpiredOtpCode?.secondsRemaining,
      };
      return data;
    }

    if (user && user.blockedAt && dateDiff(user.blockedAt) <= 0) {
      user = await this.setAttempt(user.id, 0);
    }

    if (user && user.verificationAttempt > 2 && user.blockedAt && compareTwoDate(user.blockedAt)) {
      throw new ForbiddenException(
        `Too many attempt to registration, try after ${dateDiff(user.blockedAt)} minutes!`,
      );
    }

    return this.prisma.$transaction(async (trx: PrismaService) => {
      if (!user) {
        // Create user if not exists
        user = await trx.users.create({
          data: {
            email,
            phoneNumber,
            fullName: registerDto.fullName,
            password: hashedPassword,
            authMethod: 'local',
            provider: 'local',
            role: 'user',
            isVerified: phoneNumber ? true : false, // Phone users are auto-verified
            accessEndAt: moment().add(1, 'month').toDate(),
          },
        });
      }

      // If phone number registration, return tokens directly (no OTP needed)
      if (phoneNumber) {
        // Update last login
        await trx.users.update({
          where: { id: user.id },
          data: { lastLoginAt: new Date() },
        });

        delete user.password;
        const tokens = await this.generateTokens(user, trx);
        return {
          ...tokens,
          user: {
            id: user.id,
            fullName: user.fullName,
            email: user.email,
            phoneNumber: user.phoneNumber,
            isVerified: user.isVerified,
            authMethod: user.authMethod,
            provider: user.provider,
          },
        };
      }

      // Email registration - continue with OTP flow
      // Increment verification attempt
      await trx.users.update({
        where: { id: user.id },
        data: { verificationAttempt: user.verificationAttempt + 1 },
      });

      // Dev/test OTP (production'da kod har doim tasodifiy)
      let customOtp = null;
      if (NODE_ENV !== 'production') customOtp = 111111;

      // Generate OTP for email only
      const otpData = await this.oneTimeCodeService.generate(
        {
          email,
          userId: user.id,
          otp: customOtp,
        },
        trx,
      );

      // Send OTP via email
      if (NODE_ENV === 'production') {
        this.mailService.sendOtpToVerifyEmail(email, otpData.otp);
      }

      // Cache the OTP
      await this.redisService.cache(otpData.code, otpData, REDIS_DURATION_2_MINS);

      return {
        code: otpData.code,
        status: 'otp_send',
        email: encodeEmail(email),
        seconds: 120,
      };
    });
  }

  async login(loginDto: ILoginDto, ip?: string): Promise<ITokens> {
    // Validate that either email or phoneNumber is provided
    if (!loginDto.email && !loginDto.phoneNumber) {
      throw new BadRequestException('Either email or phone number is required');
    }

    const ipKey = ip ? `login_fail:ip:${ip}` : undefined;
    await this.assertLoginNotLocked(ipKey, LOGIN_MAX_FAILED_PER_IP);

    // Find user by email or phone number
    const user = await this.prisma.users.findFirst({
      where: {
        OR: [
          loginDto.email ? { email: loginDto.email, isDeleted: false } : {},
          loginDto.phoneNumber ? { phoneNumber: loginDto.phoneNumber, isDeleted: false } : {},
        ].filter((condition) => Object.keys(condition).length > 0),
      },
    });

    if (!user) {
      await this.registerLoginFailure(ipKey);
      throw new UnauthorizedException('Invalid credentials');
    }

    // Akkaunt bo'yicha hisob: ko'p IP'dan bitta akkauntga urinish ham to'xtaydi
    const userKey = `login_fail:user:${user.id}`;
    await this.assertLoginNotLocked(userKey, LOGIN_MAX_FAILED_PER_ACCOUNT);

    // Check if user has a password (local auth users should have one)
    if (!user.password) {
      throw new BadRequestException('Please sign in with Google');
    }

    const isPasswordValid = await bcrypt.compare(loginDto.password, user.password);

    if (!isPasswordValid) {
      await this.registerLoginFailure(ipKey);
      await this.registerLoginFailure(userKey);
      throw new UnauthorizedException('Invalid credentials');
    }

    await this.redisService.del(userKey);

    // Validate access period
    const now = new Date();
    if (
      user.role === ROLES.USER &&
      ((user.accessStartAt && user.accessStartAt > now) ||
        (user.accessEndAt && user.accessEndAt < now))
    ) {
      throw new ForbiddenException('Your permission has expired');
    }

    return this.prisma.$transaction(async (trx: PrismaService) => {
      // Update last login
      await trx.users.update({
        where: { id: user.id },
        data: { lastLoginAt: new Date() },
      });

      delete user.password;
      const tokens = await this.generateTokens(user, trx);
      return {
        ...tokens,
        user: {
          id: user.id,
          fullName: user.fullName,
          email: user.email,
          phoneNumber: user.phoneNumber,
          isVerified: user.isVerified,
          authMethod: user.authMethod,
          provider: user.provider,
        },
      };
    });
  }

  private async assertLoginNotLocked(key: string | undefined, maxFailed: number): Promise<void> {
    if (!key) return;

    const failed = Number(await this.redisService.get(key)) || 0;
    if (failed >= maxFailed) {
      throw new HttpException(
        'Too many failed login attempts, try again in 15 minutes',
        HttpStatus.TOO_MANY_REQUESTS,
      );
    }
  }

  private async registerLoginFailure(key: string | undefined): Promise<void> {
    if (!key) return;

    const failed = (Number(await this.redisService.get(key)) || 0) + 1;
    await this.redisService.set(key, failed, LOGIN_FAIL_WINDOW);
  }

  async refreshTokens(refresh_token: string, user: IUserSession | IUser): Promise<ITokens> {
    let payload: ITokenPayload;
    try {
      payload = await this.jwtService.verifyAsync<ITokenPayload>(refresh_token, {
        secret: JWT_CONSTANTS.REFRESH_TOKEN_SECRET,
      });
    } catch {
      throw new UnauthorizedException('Invalid refresh token');
    }

    // Refresh token so'rov yuborgan foydalanuvchiniki bo'lishi shart
    if (payload.id !== user.id) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    const storedToken = await this.prisma.refreshToken.findUnique({
      where: { token: refresh_token, isDeleted: false },
    });

    if (!storedToken || storedToken.expiresAt < new Date()) {
      throw new UnauthorizedException('Invalid refresh token');
    }

    // Verify session is still active
    const session = await this.prisma.userSessions.findFirst({
      where: {
        sessionId: payload.sessionId,
        isActive: true,
        isDeleted: false,
      },
    });

    if (!session) {
      throw new UnauthorizedException('Session has been terminated');
    }

    return this.prisma.$transaction(async (trx: PrismaService) => {
      // Eski sessiya va ishlatilgan refresh token yopiladi. Avval sessiya `userId` ustunidan
      // sessionId bilan qidirilardi va hech narsa yopilmasdi.
      await trx.userSessions.updateMany({
        where: { sessionId: payload.sessionId, isDeleted: false },
        data: {
          isActive: false,
          updatedAt: new Date(),
          updatedBy: user.id,
        },
      });

      await trx.refreshToken.update({
        where: { id: storedToken.id },
        data: { isDeleted: true, deletedAt: new Date(), deletedBy: user.id },
      });

      const tokens = await this.generateTokens(user, trx);
      return { ...tokens, user };
    });
  }

  logout(user: IUserSession): Promise<null> {
    return this.prisma.$transaction(async (trx: PrismaService) => {
      await trx.refreshToken.updateMany({
        where: { userId: user.id, isDeleted: false, token: user.token },
        data: {
          isDeleted: true,
          deletedAt: new Date(),
          deletedBy: user.id,
        },
      });

      // Use updateMany to handle cases where session might not exist
      await trx.userSessions.updateMany({
        where: {
          sessionId: user.sessionId,
          isDeleted: false,
          isActive: true,
        },
        data: {
          isActive: false,
          updatedAt: new Date(),
          updatedBy: user.id,
        },
      });

      return null;
    });
  }

  async validateSession(sessionId: string): Promise<boolean> {
    // Baza xatosi 401 bo'lib qaytmasin (front 401 da foydalanuvchini chiqarib yuboradi):
    // xato yuqoriga ketadi va 500 bo'ladi.
    const session = await this.prisma.userSessions.findFirst({
      where: { sessionId: sessionId, isActive: true, isDeleted: false },
      select: { id: true },
    });

    return !!session;
  }

  async validateToken(token: string): Promise<boolean> {
    try {
      const payload = await this.jwtService.verifyAsync<ITokenPayload>(token, {
        secret: JWT_CONSTANTS.ACCESS_TOKEN_SECRET,
      });

      if (!payload || !payload.sessionId) {
        return false;
      }

      return this.validateSession(payload.sessionId);
    } catch (error) {
      console.error('Token validation error:', error);
      return false;
    }
  }

  async parseToken(token: string): Promise<ITokenPayload | null> {
    try {
      const payload = await this.jwtService.verifyAsync<ITokenPayload>(token, {
        secret: JWT_CONSTANTS.ACCESS_TOKEN_SECRET,
      });

      return payload;
    } catch (error) {
      return null;
    }
  }

  async generateTokens(
    user: IUserSession | IUser | Users,
    trx: Prisma.TransactionClient = this.prisma,
  ): Promise<ITokens> {
    const sessionId = uuidv4();
    const { id: userId } = user;

    // Minimal safe payload
    const payload: ITokenPayload = {
      id: userId,
      email: user.email,
      sessionId,
      isVerified: user.isVerified,
    };

    // Get last 1 session (we keep only 1 previous + new one)
    const activeSessions = await trx.userSessions.findMany({
      where: {
        userId,
        isActive: true,
        isDeleted: false,
      },
      orderBy: { createdAt: 'desc' },
      take: 2,
    });

    const sessionIdsToKeep = activeSessions.map((s) => s.id);

    // Delete ONLY session of the current user
    await trx.userSessions.updateMany({
      where: {
        userId, // IMPORTANT FIX
        id: { notIn: sessionIdsToKeep },
      },
      data: {
        isActive: false,
        isDeleted: true,
        deletedAt: new Date(),
        deletedBy: userId,
        updatedAt: new Date(),
        updatedBy: userId,
      },
    });

    // Create new session
    await trx.userSessions.create({
      data: {
        userId,
        sessionId,
        isActive: true,
        lastActivity: new Date(),
        createdBy: userId,
        updatedBy: userId,
      },
    });

    // Generate tokens
    const [accessToken, refreshToken] = await Promise.all([
      this.jwtService.signAsync(payload, {
        secret: JWT_CONSTANTS.ACCESS_TOKEN_SECRET,
      }),
      this.jwtService.signAsync(payload, {
        secret: JWT_CONSTANTS.REFRESH_TOKEN_SECRET,
      }),
    ]);

    // Save refresh token
    await trx.refreshToken.create({
      data: {
        userId,
        token: refreshToken,
        expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
      },
    });

    return { accessToken, refreshToken };
  }

  async userVerifyInfo(tokenUser: IUserSession) {
    const user = await this.prisma.users.findFirst({
      where: { id: tokenUser.id, isDeleted: false },
      select: {
        id: true,
        fullName: true,
        email: true,
        isVerified: true,
        createdAt: true,
        provider: true,
        authMethod: true,
      },
    });

    return user;
  }

  setAttempt(id: string, attempt: number): Promise<Users> {
    const data: Prisma.UsersUpdateInput = { verificationAttempt: attempt, blockedAt: null };
    if (attempt >= 3) {
      data.blockedAt = expireTime(USER_BLOCK_TIME_FOR_AUTH);
    } else if (attempt <= 1) {
      data.blockedAt = null;
    }

    return this.prisma.users.update({
      where: { id, isDeleted: false },
      data,
    });
  }

  async forgotPassword(email: string) {
    const normalizedEmail = email.toLowerCase();

    // Find user by email
    let user = await this.prisma.users.findFirst({
      where: { email: normalizedEmail, isDeleted: false },
    });

    if (!user) {
      throw new UnauthorizedException('User with this email does not exist');
    }

    if (!user.isVerified) {
      throw new UnauthorizedException('Please verify your email first');
    }

    // Check if user is blocked
    if (user.blockedAt && dateDiff(user.blockedAt) <= 0) {
      user = await this.setAttempt(user.id, 0);
    }

    if (user.verificationAttempt > 2 && user.blockedAt && compareTwoDate(user.blockedAt)) {
      throw new ForbiddenException(
        `Too many attempts, try after ${dateDiff(user.blockedAt)} minutes!`,
      );
    }

    // Check for existing non-expired OTP
    const getNotExpiredOtpCode = await this.oneTimeCodeService.getNotExpiredOtpCode(user.id);

    if (getNotExpiredOtpCode) {
      return {
        code: getNotExpiredOtpCode.code,
        status: 'reset_code_sent',
        email: encodeEmail(normalizedEmail),
        seconds: getNotExpiredOtpCode.secondsRemaining,
        message: 'Reset code already sent to your email',
      };
    }

    return this.prisma.$transaction(async (trx: PrismaService) => {
      // Increment verification attempt
      await trx.users.update({
        where: { id: user.id },
        data: { verificationAttempt: user.verificationAttempt + 1 },
      });

      // Generate OTP for password reset
      let customOtp = null;
      if (NODE_ENV !== 'production') customOtp = 111111;

      const otpData = await this.oneTimeCodeService.generate(
        {
          email: normalizedEmail,
          userId: user.id,
          otp: customOtp,
        },
        trx,
      );

      // Send reset code via email
      if (NODE_ENV === 'production') {
        this.mailService.sendOtpToVerifyPasswordReset(normalizedEmail, otpData.otp);
      }

      // Cache the OTP
      await this.redisService.cache(otpData.code, otpData, REDIS_DURATION_2_MINS);

      return {
        code: otpData.code,
        status: 'reset_code_sent',
        email: encodeEmail(normalizedEmail),
        seconds: 120,
        message: 'Password reset code sent to your email',
      };
    });
  }

  async resetPassword(code: string, otp: string, newPassword: string) {
    const getGeneratedInCache = await this.redisService.get(code);

    if (!getGeneratedInCache) {
      throw new UnauthorizedException('Reset code expired or invalid');
    }

    // Verify OTP (master-kod yo'q: faqat emailga yuborilgan kod)
    if (getGeneratedInCache.otp !== otp) {
      await this.oneTimeCodeService.registerFailedAttempt(code);
      throw new UnauthorizedException('Invalid reset code');
    }

    // Check if OTP is expired
    if (!compareTwoDate(getGeneratedInCache.expiredAt)) {
      throw new UnauthorizedException('Reset code has expired');
    }

    const { email, userId } = getGeneratedInCache;
    const user = await this.prisma.users.findFirst({
      where: { email: email.toLowerCase(), isDeleted: false },
    });

    if (!user) {
      throw new UnauthorizedException('User not found');
    }

    return this.prisma.$transaction(async (trx: PrismaService) => {
      // Hash new password
      const hashedPassword = await bcrypt.hash(newPassword, 10);

      // Update user password and reset attempts
      await trx.users.update({
        where: { id: userId },
        data: {
          password: hashedPassword,
          verificationAttempt: 0,
          blockedAt: null,
          updatedAt: new Date(),
        },
      });

      // Invalidate all existing sessions for security
      await trx.userSessions.updateMany({
        where: { userId: userId, isActive: true },
        data: {
          isActive: false,
          isDeleted: true,
          deletedAt: new Date(),
          deletedBy: userId,
        },
      });

      // Delete all refresh tokens
      await trx.refreshToken.deleteMany({
        where: { userId: userId },
      });

      // Remove OTP from cache
      await this.redisService.del(code);

      // Delete OTP from database
      await trx.oneTimeCodes.deleteMany({
        where: { userId: userId },
      });

      return {
        status: 'password_reset_successful',
        message: 'Password has been reset successfully. Please login with your new password.',
        email: encodeEmail(email),
      };
    });
  }
}
