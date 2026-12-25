import type { NextRequest } from "next/server";
import { getStripeConnectWebhookSecret } from "@/lib/stripe/client";
import { receiveStripeWebhook } from "@/lib/stripe/webhook";

export async function POST(request: NextRequest) {
  return receiveStripeWebhook(request, "connect", getStripeConnectWebhookSecret);
}
