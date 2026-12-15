import { Injectable, UnauthorizedException } from '@nestjs/common';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';
import { AuthService } from '../services/auth.service';
import { ITokenPayload } from '../interfaces/auth.interface';
import { JWT_CONSTANTS } from '@common/constants';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy) {
  constructor(private readonly authService: AuthService) {
    super({
      jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
      secretOrKey: JWT_CONSTANTS.ACCESS_TOKEN_SECRET,
    });
  }

  async validate(payload: ITokenPayload) {
    if (!payload?.id || !payload.sessionId) {
      throw new UnauthorizedException('Invalid token payload');
    }

    // Tokenning muddati yo'q, shuning uchun uni bekor qilishning yagona yo'li - sessiya.
    // Logout, parolni tiklash, admin yangi parol qo'yishi va qurilmalar chegarasi sessiyani
    // yopadi; shu tekshiruvsiz yopilgan sessiya tokeni ishlayverardi.
    const isSessionValid = await this.authService.validateSession(payload.sessionId);

    if (!isSessionValid) {
      throw new UnauthorizedException('Session has expired or been terminated');
    }

    return {
      id: payload.id,
      email: payload.email,
      sessionId: payload.sessionId,
      isVerified: payload.isVerified,
    };
  }
}
