CREATE TYPE "public"."regularization_status" AS ENUM('PENDING', 'APPROVED', 'REJECTED', 'CANCELLED');--> statement-breakpoint
ALTER TYPE "public"."punch_source" ADD VALUE 'REGULARIZED';--> statement-breakpoint
CREATE TABLE "regularization_request" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"employee_id" uuid NOT NULL,
	"attendance_date" date NOT NULL,
	"in_at" timestamp with time zone,
	"out_at" timestamp with time zone,
	"reason" text NOT NULL,
	"status" "regularization_status" DEFAULT 'PENDING' NOT NULL,
	"decided_by_user_id" uuid,
	"decided_at" timestamp with time zone,
	"decision_note" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_by" uuid,
	CONSTRAINT "regularization_request_times_ck" CHECK ("regularization_request"."in_at" is not null or "regularization_request"."out_at" is not null),
	CONSTRAINT "regularization_request_order_ck" CHECK ("regularization_request"."in_at" is null or "regularization_request"."out_at" is null or "regularization_request"."in_at" < "regularization_request"."out_at")
);
--> statement-breakpoint
ALTER TABLE "punch_event" ADD COLUMN "regularization_id" uuid;--> statement-breakpoint
ALTER TABLE "regularization_request" ADD CONSTRAINT "regularization_request_tenant_id_tenant_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenant"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "regularization_request" ADD CONSTRAINT "regularization_request_employee_id_employee_id_fk" FOREIGN KEY ("employee_id") REFERENCES "public"."employee"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "regularization_request_tenant_idx" ON "regularization_request" USING btree ("tenant_id","status");--> statement-breakpoint
CREATE INDEX "regularization_request_employee_idx" ON "regularization_request" USING btree ("employee_id","attendance_date");--> statement-breakpoint
CREATE UNIQUE INDEX "regularization_request_pending_uq" ON "regularization_request" USING btree ("employee_id","attendance_date") WHERE status = 'PENDING';--> statement-breakpoint
ALTER TABLE "punch_event" ADD CONSTRAINT "punch_event_regularization_id_regularization_request_id_fk" FOREIGN KEY ("regularization_id") REFERENCES "public"."regularization_request"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "punch_event_regularization_uq" ON "punch_event" USING btree ("regularization_id","direction") WHERE regularization_id is not null;--> statement-breakpoint
ALTER TABLE "punch_event" ADD CONSTRAINT "punch_event_regularized_ck" CHECK (("punch_event"."source"::text = 'REGULARIZED') = ("punch_event"."regularization_id" is not null));