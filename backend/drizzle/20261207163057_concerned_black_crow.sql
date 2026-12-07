CREATE TABLE "contador_numero_pedido" (
	"restaurante_id" text PRIMARY KEY NOT NULL,
	"ultimo_numero" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "comandas" ADD COLUMN "numero_pedido" integer;--> statement-breakpoint
ALTER TABLE "comandas_historico" ADD COLUMN "numero_pedido" integer;--> statement-breakpoint
ALTER TABLE "contador_numero_pedido" ADD CONSTRAINT "contador_numero_pedido_restaurante_id_restaurante_id_fk" FOREIGN KEY ("restaurante_id") REFERENCES "public"."restaurante"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_comandas_restaurante_numero_pedido" ON "comandas" USING btree ("restaurante_id","numero_pedido") WHERE "comandas"."numero_pedido" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_comandas_historico_restaurante_numero_pedido" ON "comandas_historico" USING btree ("restaurante_id","numero_pedido") WHERE "comandas_historico"."numero_pedido" IS NOT NULL;