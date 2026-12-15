import { Injectable } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { RedisService } from '@common/redis/redis.service';
import { REDIS_DURATION_5_MINS } from '@common/redis/durations';
import { USER_BLOCK_TIME_FOR_AUTH, expireTime, randomNumber, randomString } from '@utils';

// Bitta kod uchun shuncha noto'g'ri urinishdan keyin kod bekor qilinadi (6 xonali kodni
// tanlab topib bo'lmasin). Foydalanuvchi yangi kod so'raydi.
export const OTP_MAX_FAILED_ATTEMPTS = 5;

@Injectable()
export class OneTimeCodeService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redisService: RedisService,
  ) {}

  /**
   * Noto'g'ri kiritilgan kodni sanaydi. Chegara to'lsa kod keshdan o'chiriladi va
   * keyingi urinishlar "kod topilmadi" bilan rad etiladi.
   */
  async registerFailedAttempt(code: string): Promise<void> {
    const key = `otp_fail:${code}`;
    const failed = (Number(await this.redisService.get(key)) || 0) + 1;

    if (failed >= OTP_MAX_FAILED_ATTEMPTS) {
      await this.redisService.del(code);
      await this.redisService.del(key);
      return;
    }

    await this.redisService.set(key, failed, REDIS_DURATION_5_MINS);
  }

  generate(
    { email, userId, otp }: { email: string; userId: string; otp?: number },
    trx: PrismaService = this.prisma,
  ) {
    if (!otp) {
      otp = randomNumber();
    }

    return trx.oneTimeCodes.create({
      data: {
        email,
        userId,
        otp: otp.toString(),
        code: randomString(64).toString(),
        expiredAt: expireTime(USER_BLOCK_TIME_FOR_AUTH),
      },
    });
  }

  findOne(code: string) {
    return this.prisma.oneTimeCodes.findFirst({
      where: {
        code,
        isDeleted: false,
      },
    });
  }

  async getNotExpiredOtpCode(
    userId: string,
  ): Promise<{ code: string; secondsRemaining: number } | null> {
    const otp = await this.prisma.oneTimeCodes.findFirst({
      where: {
        userId,
        isDeleted: false,
        expiredAt: {
          gt: new Date(),
        },
      },
      select: {
        code: true,
        expiredAt: true,
      },
    });

    if (!otp) return null;

    const now = new Date();
    const secondsRemaining = Math.floor((otp.expiredAt.getTime() - now.getTime()) / 1000);

    return {
      code: otp.code,
      secondsRemaining,
    };
  }

  delete(code: string) {
    return this.prisma.oneTimeCodes.update({
      where: {
        code,
      },
      data: {
        isDeleted: true,
      },
    });
  }
}
