-- AlterTable: admin savolni o'quvchilardan yashirishi uchun
ALTER TABLE "questions" ADD COLUMN "is_hidden" BOOLEAN NOT NULL DEFAULT false;

-- CreateIndex
CREATE INDEX "questions_is_hidden_idx" ON "questions"("is_hidden");
