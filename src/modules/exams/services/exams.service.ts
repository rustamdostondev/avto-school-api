import { Injectable, BadRequestException, NotFoundException } from '@nestjs/common';
import { PrismaService } from 'src/prisma/prisma.service';
import { IUserSession } from '@modules/auth/interfaces/auth.interface';
import { IStartExamDto } from '../interfaces/exam.interface';
import { Prisma } from '@prisma/client';
import { DEFAULT_RANDOM_QUESTION_COUNT, RANDOM_HISTORY_LIMIT } from '../exam.constants';

const examQuestionSelect = {
  id: true,
  title: true,
  info: true,
  createdAt: true,
  file: {
    select: { id: true, name: true, path: true },
  },
  answers: {
    where: { isDeleted: false },
    select: { id: true, title: true, isCorrect: true },
  },
} satisfies Prisma.QuestionsSelect;

type ExamQuestion = Prisma.QuestionsGetPayload<{ select: typeof examQuestionSelect }>;

/** Fisher–Yates: har bir tartib teng ehtimolli (sort(() => Math.random() - 0.5) emas) */
function shuffle<T>(items: readonly T[]): T[] {
  const result = [...items];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

/** Savolda kamida 2 ta javob va aynan bitta to'g'ri javob bo'lishi kerak */
function isValidQuestion(question: ExamQuestion): boolean {
  const correctCount = question.answers.filter((a) => a.isCorrect).length;
  return question.answers.length >= 2 && correctCount === 1;
}

/** Bir xil savol (matn + rasm) bir nechta biletda turishi mumkin — ularni bitta kalit birlashtiradi */
function questionContentKey(question: ExamQuestion): string {
  const title = (question.title ?? {}) as Record<string, unknown>;
  const text = String(title.oz || title.uz || title.ru || '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
  if (!text) return `id:${question.id}`;
  return `${text}|${question.file?.path ?? question.file?.name ?? ''}`;
}

/** Bir xil savollarni guruhlaydi (tartib saqlanadi) */
function groupByContent(questions: ExamQuestion[]): Map<string, ExamQuestion[]> {
  const groups = new Map<string, ExamQuestion[]>();
  for (const question of questions) {
    const key = questionContentKey(question);
    const group = groups.get(key);
    if (group) group.push(question);
    else groups.set(key, [question]);
  }
  return groups;
}

@Injectable()
export class ExamsService {
  constructor(private readonly prisma: PrismaService) {}

  async startExam(data: IStartExamDto, user: IUserSession) {
    const questionCount =
      data.type === 'RANDOM' ? (data.questionCount ?? DEFAULT_RANDOM_QUESTION_COUNT) : undefined;

    // Tugatilmagan imtihon davom ettiriladi; vaqti tugagan bo'lsa yopilib, yangisi boshlanadi
    if (!data.forceNew) {
      const existingExam = await this.findActiveExam(user.id, data, questionCount);
      if (existingExam) {
        if (this.getRemainingMinutes(existingExam) > 0) {
          return this.formatExamResponse(existingExam, undefined, user.id);
        }
        await this.expireExams({ id: existingExam.id });
      }
    }

    // Validate exam type requirements
    await this.validateExamType(data);

    // Yangi yakuniy imtihon: eski tugatilmaganlari yopiladi (faol RANDOM imtihon bittadan oshmaydi)
    if (data.type === 'RANDOM') {
      await this.expireExams({ userId: user.id, type: 'RANDOM', isDeleted: false });
    }

    // Get questions based on exam type
    const questions = await this.getQuestionsByType(data, user.id, questionCount);

    // Create new exam session
    const examSession = await this.createExamSession(data, user.id, questions);

    return this.formatExamResponse(examSession, questions, user.id);
  }

  async finish(sessionId: string, submitDto: { correctQuestionIds: string[] }, user: IUserSession) {
    // Find the active exam session
    const examSession = await this.prisma.exams.findFirst({
      where: {
        id: sessionId,
        userId: user.id,
        status: 'active',
        isDeleted: false,
      },
    });

    if (!examSession) {
      throw new NotFoundException('Active exam session not found');
    }

    // Faqat shu sessiyadagi savollar hisoblanadi, har biri bir marta
    const sessionQuestionIds = new Set(examSession.questionIds);
    const correctQuestionIds = [...new Set(submitDto.correctQuestionIds)].filter((id) =>
      sessionQuestionIds.has(id),
    );
    const correctCount = correctQuestionIds.length;

    // Update exam session with correct question IDs and finish the exam
    return await this.prisma.exams.update({
      where: { id: sessionId },
      data: {
        correctQuestionsIds: correctQuestionIds,
        correctQuestionCount: correctCount,
        status: 'completed',
        endedAt: new Date(),
      },
      select: {
        id: true,
        correctQuestionCount: true,
        questionCount: true,
      },
    });
  }

  async getExamStatistics(user: IUserSession) {
    // Get all exam counts by status for the user
    const examCounts = await this.prisma.exams.groupBy({
      by: ['status'],
      where: {
        userId: user.id,
        isDeleted: false,
      },
      _count: {
        status: true,
      },
    });

    // Get the highest score from completed exams
    const highestScoreExam = await this.prisma.exams.findFirst({
      where: {
        userId: user.id,
        status: 'completed',
        isDeleted: false,
      },
      orderBy: {
        correctQuestionCount: 'desc',
      },
      select: {
        correctQuestionCount: true,
        questionCount: true,
      },
    });

    // Get the most recent exam to calculate days since last exam
    const lastExam = await this.prisma.exams.findFirst({
      where: {
        userId: user.id,
        isDeleted: false,
      },
      orderBy: {
        createdAt: 'desc',
      },
      select: {
        createdAt: true,
      },
    });

    // Initialize default counts
    const statistics = {
      completed: 0,
      active: 0,
      expired: 0,
      total: 0,
    };

    // Map the results to our statistics object
    examCounts.forEach((item) => {
      const count = item._count.status;
      statistics.total += count;

      switch (item.status) {
        case 'completed':
          statistics.completed = count;
          break;
        case 'active':
          statistics.active = count;
          break;
        case 'expired':
          statistics.expired = count;
          break;
      }
    });

    // Calculate highest score percentage
    const highestScore = highestScoreExam
      ? Math.round((highestScoreExam.correctQuestionCount / highestScoreExam.questionCount) * 100)
      : 0;

    // Calculate days since last exam
    const daysSinceLastExam = lastExam
      ? Math.floor((Date.now() - lastExam.createdAt.getTime()) / (1000 * 60 * 60 * 24))
      : 0;

    return {
      totalExams: statistics.total,
      completedExams: statistics.completed,
      activeExams: statistics.active,
      expiredExams: statistics.expired,
      statistics: [
        {
          label: {
            uz: 'Ишланган тестлар',
            oz: 'Ishlangan testlar',
            ru: 'Выполненные тесты',
          },
          count: statistics.completed,
          type: 'completed',
        },
        {
          label: {
            uz: 'Энг юқори натижа',
            oz: 'Eng yuqori natija',
            ru: 'Наиболее высокий результат',
          },
          count: highestScore,
          type: 'percentage',
        },
        {
          label: {
            uz: 'Сўнгги тест',
            oz: 'Songgi test',
            ru: 'Последний тест',
          },
          count: daysSinceLastExam,
          type: 'days',
        },
      ],
    };
  }

  private findActiveExam(userId: string, data: IStartExamDto, questionCount?: number) {
    const whereClause: Prisma.ExamsWhereInput = {
      userId,
      status: 'active',
      type: data.type,
      isDeleted: false,
    };

    if (data.type === 'SUBJECT' && data.subjectId) {
      whereClause.subjectId = data.subjectId;
    } else if (data.type === 'TICKET' && data.ticketId) {
      whereClause.ticketId = data.ticketId;
    } else if (data.type === 'RANDOM' && questionCount) {
      whereClause.questionCount = questionCount;
    }

    return this.prisma.exams.findFirst({
      where: whereClause,
      include: {
        subject: true,
        ticket: true,
      },
    });
  }

  private async validateExamType(data: IStartExamDto) {
    if (data.type === 'SUBJECT') {
      if (!data.subjectId) {
        throw new BadRequestException('Subject ID is required for SUBJECT exam type');
      }
      const subject = await this.prisma.subjects.findUnique({
        where: { id: data.subjectId, isDeleted: false },
      });
      if (!subject) {
        throw new NotFoundException('Subject not found');
      }
    } else if (data.type === 'TICKET') {
      if (!data.ticketId) {
        throw new BadRequestException('Ticket ID is required for TICKET exam type');
      }
      const ticket = await this.prisma.tickets.findUnique({
        where: { id: data.ticketId, isDeleted: false },
      });
      if (!ticket) {
        throw new NotFoundException('Ticket not found');
      }
    }
  }

  private async getQuestionsByType(data: IStartExamDto, userId: string, questionCount?: number) {
    // Yashirin, o'chirilgan hamda o'chirilgan bilet/mavzudagi savollar o'quvchiga berilmaydi
    const whereClause: Prisma.QuestionsWhereInput = {
      isDeleted: false,
      isHidden: false,
      ticket: { isDeleted: false },
      subject: { isDeleted: false },
    };

    switch (data.type) {
      case 'SUBJECT':
        whereClause.subjectId = data.subjectId;
        break;
      case 'TICKET':
        whereClause.ticketId = data.ticketId;
        break;
      case 'RANDOM':
        // No additional filter for random questions
        break;
    }

    const allQuestions = await this.prisma.questions.findMany({
      where: whereClause,
      select: examQuestionSelect,
      orderBy: { createdAt: 'asc' },
    });

    // Javoblari to'liq bo'lmagan bitta savol butun testni buzmasin — u tashlab o'tiladi
    const questions = allQuestions.filter(isValidQuestion);

    if (data.type === 'RANDOM') {
      return this.pickRandomQuestions(
        questions,
        questionCount ?? DEFAULT_RANDOM_QUESTION_COUNT,
        userId,
      );
    }

    // Mavzu bo'yicha testda bir xil savol ikki marta chiqmasin; bilet tarkibi o'zgarmaydi
    const result =
      data.type === 'SUBJECT'
        ? [...groupByContent(questions).values()].map((group) => group[0])
        : questions;
    this.ensureEnoughQuestions(result.length, 1);
    return result;
  }

  /**
   * Yakuniy imtihon savollari:
   * - bitta imtihonda bir xil savol (id yoki matn + rasm bo'yicha) ikki marta chiqmaydi;
   * - foydalanuvchi oldingi imtihonlarda ko'rgan savollar baza tugamaguncha qaytarilmaydi
   *   (eng eski ko'rilganlari birinchi bo'lib qaytadi).
   */
  private async pickRandomQuestions(
    questions: ExamQuestion[],
    count: number,
    userId: string,
  ): Promise<ExamQuestion[]> {
    const groups = groupByContent(questions);
    this.ensureEnoughQuestions(groups.size, count);

    const keyByQuestionId = new Map<string, string>();
    groups.forEach((group, key) => group.forEach((q) => keyByQuestionId.set(q.id, key)));

    const history = await this.prisma.exams.findMany({
      where: { userId, type: 'RANDOM', isDeleted: false },
      orderBy: { createdAt: 'desc' },
      take: RANDOM_HISTORY_LIMIT,
      select: { questionIds: true },
    });

    // Yangidan eskiga: kamida `count` ta ko'rilmagan savol qoladigan darajagacha "ko'rilgan" deb belgilanadi
    const seenKeys = new Set<string>();
    for (const exam of history) {
      const examKeys = new Set<string>();
      for (const id of exam.questionIds) {
        const key = keyByQuestionId.get(id);
        if (key && !seenKeys.has(key)) examKeys.add(key);
      }
      if (seenKeys.size + examKeys.size > groups.size - count) break;
      examKeys.forEach((key) => seenKeys.add(key));
    }

    const freshKeys = [...groups.keys()].filter((key) => !seenKeys.has(key));
    return shuffle(freshKeys)
      .slice(0, count)
      .map((key) => {
        const group = groups.get(key)!;
        return group[Math.floor(Math.random() * group.length)];
      });
  }

  private ensureEnoughQuestions(available: number, required: number) {
    if (available < required) {
      throw new BadRequestException(
        `Insufficient questions available. Required: ${required}, Available: ${available}`,
      );
    }
  }

  private getRemainingMinutes(examSession: { startedAt: Date; timeLimit: number }): number {
    const timeSpent = Math.floor((Date.now() - examSession.startedAt.getTime()) / (1000 * 60));
    return examSession.timeLimit - timeSpent;
  }

  private expireExams(where: Prisma.ExamsWhereInput) {
    return this.prisma.exams.updateMany({
      where: { ...where, status: 'active' },
      data: { status: 'expired', endedAt: new Date() },
    });
  }

  private createExamSession(data: IStartExamDto, userId: string, questions: ExamQuestion[]) {
    const questionIds = questions.map((q) => q.id);
    const startTime = new Date();
    const timeLimit = questions.length; // 1 minute per question

    return this.prisma.exams.create({
      data: {
        userId,
        subjectId: data.subjectId || null,
        ticketId: data.ticketId || null,
        type: data.type,
        startedAt: startTime,
        timeLimit: timeLimit,
        status: 'active',
        questionIds,
        correctQuestionsIds: [],
        questionCount: questions.length,
        correctQuestionCount: 0,
      },
      include: {
        subject: true,
        ticket: true,
      },
    });
  }

  private async formatExamResponse(
    examSession,
    questions: ExamQuestion[] | undefined,
    userId: string,
  ) {
    // If questions are not provided, we need to fetch them for existing exam
    if (!questions) {
      // For existing exam, fetch questions by IDs
      const timeSpent = Math.floor((Date.now() - examSession.startedAt.getTime()) / (1000 * 60));
      const remainingTime = Math.max(0, examSession.timeLimit - timeSpent);

      if (remainingTime <= 0) {
        // Auto-expire the session
        await this.prisma.exams.update({
          where: { id: examSession.id },
          data: { status: 'expired', endedAt: new Date() },
        });
      }

      // Fetch questions by their IDs to return complete question data
      const existingQuestions = await this.prisma.questions.findMany({
        where: {
          id: { in: examSession.questionIds },
          isDeleted: false,
        },
        select: examQuestionSelect,
      });

      const savedExistingQuestions = await this.prisma.savedQuestions.findMany({
        where: {
          userId,
          questionId: { in: examSession.questionIds },
          isDeleted: false,
        },
        select: { questionId: true },
      });

      const savedExistingQuestionIds = new Set(savedExistingQuestions.map((s) => s.questionId));

      // Format questions for response in the same order as stored in questionIds
      const formattedQuestions = examSession.questionIds
        .map((questionId: string) => {
          const question = existingQuestions.find((q) => q.id === questionId);
          if (!question) return null;

          return {
            id: question.id,
            title: question.title,
            info: question.info || null,
            file: question.file || null,
            isSaved: savedExistingQuestionIds.has(question.id),
            answers: shuffle(question.answers).map((a) => ({
              id: a.id,
              title: a.title,
              isCorrect: a.isCorrect,
            })),
          };
        })
        .filter(Boolean);

      // Calculate expected end time
      const expectedEndTime = new Date(
        examSession.startedAt.getTime() + examSession.timeLimit * 60 * 1000,
      );

      return {
        sessionId: examSession.id,
        type: examSession.type,
        subject: examSession.subject || null,
        ticket: examSession.ticket || null,
        questions: formattedQuestions,
        timeLimit: examSession.timeLimit,
        startedAt: examSession.startedAt,
        endTime: expectedEndTime,
        isResumed: true,
        remainingTime,
        questionCount: examSession.questionCount,
      };
    }

    const questionIds = questions.map((q) => q.id);

    const savedQuestions = await this.prisma.savedQuestions.findMany({
      where: {
        userId,
        questionId: { in: questionIds },
        isDeleted: false,
      },
      select: { questionId: true },
    });

    const savedQuestionIds = new Set(savedQuestions.map((s) => s.questionId));

    // For new exam, return formatted questions
    const examQuestions = questions.map((q) => ({
      id: q.id,
      title: q.title,
      info: q.info || null,
      file: q.file || null,
      isSaved: savedQuestionIds.has(q.id),
      answers: shuffle(q.answers).map((a) => ({
        id: a.id,
        title: a.title,
        isCorrect: a.isCorrect,
      })),
    }));

    // Calculate expected end time for new exam
    const expectedEndTime = new Date(
      examSession.startedAt.getTime() + examSession.timeLimit * 60 * 1000,
    );

    return {
      sessionId: examSession.id,
      type: examSession.type,
      subject: examSession.subject || null,
      ticket: examSession.ticket || null,
      questions: examQuestions,
      timeLimit: examSession.timeLimit,
      startedAt: examSession.startedAt,
      endTime: expectedEndTime,
      questionCount: examSession.questionCount,
    };
  }
}
