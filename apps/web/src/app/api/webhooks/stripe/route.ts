import type { NextRequest } from "next/server";
import { getStripePaymentsWebhookSecret } from "@/lib/stripe/client";
import { receiveStripeWebhook } from "@/lib/stripe/webhook";

export async function POST(request: NextRequest) {
  return receiveStripeWebhook(request, "platform", getStripePaymentsWebhookSecret);
}
