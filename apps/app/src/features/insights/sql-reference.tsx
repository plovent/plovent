/**
 * What a query can read, beside where it is written: each table's columns,
 * and the project's properties, put in at the cursor by a press (API.md
 * §6.2). The properties are read once it is opened.
 */

import { Button } from "@cloudflare/kumo/components/button";
import { Collapsible } from "@cloudflare/kumo/components/collapsible";
import { Box, Row, Stack, Text } from "@plovent/ui";
import { useState } from "react";

import { Mono } from "../../components/cards.tsx";
import { Choice } from "../../components/choice.tsx";
import { PropertyPicker } from "../../components/property-picker.tsx";
import { Slot } from "../../components/slot.tsx";
import { useProject } from "../../lib/search.ts";
import { propertySql } from "./sql.ts";
import { SQL_TABLES, type SqlTableName } from "./sql-tables.ts";

const TABLE_CHOICES = Object.fromEntries(Object.keys(SQL_TABLES).map((name) => [name, name]));

export function SqlReference({ onInsert }: { onInsert: (name: string) => void }) {
	const [open, setOpen] = useState(false);
	return (
		<Collapsible.Root open={open} onOpenChange={setOpen}>
			<Collapsible.DefaultTrigger>Tables, columns and properties</Collapsible.DefaultTrigger>
			<Collapsible.DefaultPanel>{open && <Tables onInsert={onInsert} />}</Collapsible.DefaultPanel>
		</Collapsible.Root>
	);
}

function Tables({ onInsert }: { onInsert: (name: string) => void }) {
	const project = useProject();
	const [name, setName] = useState<SqlTableName>("events");
	const table = SQL_TABLES[name];
	return (
		<Stack gap="s">
			<Row gap="xs" alignItems="center" flexWrap>
				<Choice
					quiet
					label="Table"
					value={name}
					choices={TABLE_CHOICES}
					onChange={(next) => setName(next as SqlTableName)}
				/>
				<Button size="sm" variant="secondary" onClick={() => onInsert(name)}>
					Put in the table's name
				</Button>
				{name === "events" &&
					(["event", "person"] as const).map((type) => (
						<Slot key={type}>
							<PropertyPicker
								project={project.id}
								type={type}
								value={null}
								label={`Put in ${type === "event" ? "an event" : "a person"} property`}
								placeholder={`${type === "event" ? "Event" : "Person"} property…`}
								onChange={(name) => onInsert(propertySql(type, name))}
							/>
						</Slot>
					))}
			</Row>
			<Text variant="small" tone="muted" wrap="pretty">
				{table.says}
			</Text>
			<Row as="ul" gap="s" flexWrap>
				{table.columns.map((column) => (
					<Box as="li" key={column}>
						<Button size="xs" variant="secondary" onClick={() => onInsert(column)}>
							<Mono>{column}</Mono>
						</Button>
					</Box>
				))}
			</Row>
		</Stack>
	);
}
