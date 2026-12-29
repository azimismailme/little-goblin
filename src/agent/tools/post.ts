import { z } from "zod";
import { defineTool } from "../../tool.ts";
import { POST_MAX_CHARS, POST_TITLE_MAX_CHARS } from '../../posts.ts';
import type { Posts } from '../../posts.ts';
import { localTime } from "../../local-time.ts";

const schema = z.object({
	title: z.string().trim().min(1).max(POST_TITLE_MAX_CHARS).optional(),
	text: z.string().trim().min(1).max(POST_MAX_CHARS),
}).strict();

export interface PostToolDeps {
	posts: Pick<Posts, "add">;
	conversationId: string;
}

export function postTool(deps: PostToolDeps) {
	return defineTool({
		description: `Post a short update to the operator's feed: the Activity tab of the Goblin panel in the app. The post shows there as a short row: its title, the first lines of its text and its time. The operator opens the row to read all of it. The title is a plain-words name for the post, at most ${POST_TITLE_MAX_CHARS} characters; without one the row starts with the text itself. It does not notify the operator or send a message; they see it when they look. Plain text, at most ${POST_MAX_CHARS} characters. Posts cannot be edited or removed.`,
		input: schema,
		execute: (input) => {
			const { title, text } = schema.parse(input);
			const post = deps.posts.add({ conversationId: deps.conversationId, title, text });
			return { id: post.id, createdAt: localTime(post.createdAt) };
		},
	});
}
