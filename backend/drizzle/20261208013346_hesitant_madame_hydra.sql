ALTER TABLE "pedidos" ADD COLUMN "ticket_reserva_em" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "pedidos" ADD COLUMN "ticket_reserva_dispositivo" text;--> statement-breakpoint
ALTER TABLE "pedidos" ADD COLUMN "ticket_alterado" boolean DEFAULT false;