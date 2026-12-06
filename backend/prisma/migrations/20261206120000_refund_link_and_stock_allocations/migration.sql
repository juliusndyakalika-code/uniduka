-- AlterTable
ALTER TABLE "stock_movements" ADD COLUMN     "allocations" JSONB;

-- AlterTable
ALTER TABLE "transactions" ADD COLUMN     "refundOfId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "transactions_refundOfId_key" ON "transactions"("refundOfId");

-- AddForeignKey
ALTER TABLE "transactions" ADD CONSTRAINT "transactions_refundOfId_fkey" FOREIGN KEY ("refundOfId") REFERENCES "transactions"("id") ON DELETE SET NULL ON UPDATE CASCADE;
