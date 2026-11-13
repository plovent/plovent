/**
 * A new cohort (FLAGS.md §5): dynamic, by conditions on people's properties
 * and what they did, or static, the people pasted in, by person id or
 * distinct id, 100 at most, and more added from its page. Whether a cohort
 * is static can't change once it's made. Offered to a person who may
 * (`cohort:write`); the API says whether they may.
 */

import { Banner } from "@cloudflare/kumo/components/banner";
import { Button } from "@cloudflare/kumo/components/button";
import { Input, InputArea } from "@cloudflare/kumo/components/input";
import { Row, Stack, Text } from "@plovent/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useState } from "react";

import { Card } from "../../components/cards.tsx";
import { PageBody, PageHeader, Segmented } from "../../components/shell.tsx";
import { Nothing } from "../../components/states.tsx";
import { addMembers, createCohort, type MembersChanged, mayChange } from "../../lib/api.ts";
import { cohorts as cohortsQuery } from "../../lib/queries.ts";
import { useProject } from "../../lib/search.ts";
import { idsOf, isPersonId, pastedIds } from "../people/who.ts";
import { ConditionEditor, NEW_PROPERTY } from "./condition-editor.tsx";
import { complete, type Conditions, toFilters } from "./conditions.ts";

const UP = { href: "/cohorts", label: "Cohorts" };

/** People added in one call, at most: the API's. */
export const MEMBERS_AT_ONCE = 100;

/**
 * The people pasted, added to a static cohort. An id shaped as a person's
 * is tried as one first; where it names no person it is tried again as a
 * distinct id, as pasted: an anonymous visitor's is shaped the same, and
 * would else be said to name no one.
 */
export async function addPasted(
	project: string,
	cohort: number,
	pasted: string,
): Promise<MembersChanged> {
	const ids = idsOf(pasted);
	const first = await addMembers(project, cohort, {
		...(ids.person_ids.length ? { person_ids: ids.person_ids } : {}),
		...(ids.distinct_ids.length ? { distinct_ids: ids.distinct_ids } : {}),
	});
	const unnamed = new Set(first.not_found);
	const again = [
		...new Set(pastedIds(pasted).filter((id) => isPersonId(id) && unnamed.has(id.toLowerCase()))),
	];
	if (again.length === 0) return first;
	const second = await addMembers(project, cohort, { distinct_ids: again });
	const named = new Set(
		again.filter((id) => !second.not_found.includes(id)).map((id) => id.toLowerCase()),
	);
	return {
		count: second.count,
		persons: [...new Set([...first.persons, ...second.persons])],
		not_found: first.not_found.filter((id) => !named.has(id)),
	};
}

const KINDS = [
	{ value: "dynamic", label: "Dynamic" },
	{ value: "static", label: "Static" },
] as const;

export function NewCohort() {
	const project = useProject();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const [name, setName] = useState("");
	const [description, setDescription] = useState("");
	const [kind, setKind] = useState<"dynamic" | "static">("dynamic");
	const [conditions, setConditions] = useState<Conditions>({
		match: "AND",
		conditions: [NEW_PROPERTY],
	});
	const [pasted, setPasted] = useState("");
	const ids = idsOf(pasted);
	const many = ids.person_ids.length + ids.distinct_ids.length;
	const make = useMutation({
		mutationFn: async () => {
			const made = await createCohort(project.id, {
				name: name.trim(),
				...(description.trim() ? { description: description.trim() } : {}),
				...(kind === "static" ? { is_static: true } : { filters: toFilters(conditions) }),
			});
			if (kind === "static" && many > 0) await addPasted(project.id, made.id, pasted);
			return made;
		},
		onSuccess: async (made) => {
			await queryClient.invalidateQueries({ queryKey: cohortsQuery(project.id).queryKey });
			void navigate({
				to: "/cohorts/$id",
				params: { id: String(made.id) },
				search: (previous) => previous,
			});
		},
	});
	if (!mayChange("cohort:write"))
		return (
			<>
				<PageHeader title="New cohort" up={UP} />
				<Nothing
					title="No access"
					description="Your access doesn't include making cohorts: ask whoever runs this deployment."
				/>
			</>
		);
	const ready =
		name.trim() !== "" && (kind === "static" ? many <= MEMBERS_AT_ONCE : complete(conditions));
	return (
		<>
			<PageHeader title="New cohort" up={UP} />
			<PageBody>
				<Card title="Cohort" wide>
					<Stack gap="l">
						<Row gap="s" alignItems="end" flexWrap>
							<Input
								label="Name"
								placeholder="Pro customers"
								size="sm"
								maxLength={400}
								value={name}
								onChange={(event) => setName(event.target.value)}
							/>
							<Segmented
								label="Kind"
								value={kind}
								options={KINDS}
								onChange={(next) => setKind(next as "dynamic" | "static")}
							/>
						</Row>
						<InputArea
							label="Description"
							size="sm"
							maxLength={1000}
							rows={2}
							value={description}
							onValueChange={setDescription}
						/>
						{kind === "dynamic" ? (
							<ConditionEditor value={conditions} onChange={setConditions} />
						) : (
							<InputArea
								label="People"
								description={`Person ids or distinct ids, one a line, ${MEMBERS_AT_ONCE} at most; more can be added from its page. Whether it's static can't change once it's made.`}
								size="sm"
								rows={4}
								value={pasted}
								onValueChange={setPasted}
								error={
									many > MEMBERS_AT_ONCE ? `${many} ids: ${MEMBERS_AT_ONCE} at most` : undefined
								}
							/>
						)}
						{make.error && (
							<Banner variant="error" title="Not made" description={make.error.message} />
						)}
						<Row gap="s" alignItems="center">
							<Button
								size="sm"
								variant="primary"
								loading={make.isPending}
								disabled={!ready}
								onClick={() => make.mutate()}
							>
								Make the cohort
							</Button>
							{kind === "dynamic" && (
								<Text variant="small" tone="muted">
									Who's in it is worked out whenever it's asked.
								</Text>
							)}
						</Row>
					</Stack>
				</Card>
			</PageBody>
		</>
	);
}
