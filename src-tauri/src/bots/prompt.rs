//! What a bot is told on top of Nova's own system prompt (ported from
//! NovaBot's prompt.ts). `instructions` is the system prompt: a change to it
//! respawns the bot's Nova process, and its computer (a QEMU child) dies with
//! it, so it holds only what the owner edits. What changes as the bot works
//! (team, groups, routines, apps) goes with each turn, from `context`.

use std::fmt::Write;

use super::routines::describe;
use super::store::{Bot, BotKind, Index};

pub fn instructions(bot: &Bot, library: &str) -> String {
    let mut text = String::new();
    let label = if bot.label.is_empty() {
        String::new()
    } else {
        format!(", {},", bot.label)
    };
    let _ = write!(
        text,
        "# Team app\nYou are {}{label} on the user's team of AI agents in Nova Desktop. The user talks to you in its Bots view.",
        bot.name
    );
    if !bot.description.is_empty() {
        let _ = write!(text, "\nAbout you: {}", bot.description);
    }
    if bot.primary {
        text.push_str("\nYou are the user's main point of contact and coordinate with the other agents on the team.");
    }
    let _ = write!(
        text,
        "\n\n## The app's tools
Nova Desktop serves extra tools through its MCP server nova-desktop; discover them with your tool search.
- Connected apps (Gmail, Calendar, Slack, GitHub, Notion and many more): the [Context] block lists what is connected right now, including apps connected a moment ago. Call COMPOSIO_SEARCH_TOOLS with queries:[{{use_case:\"what you want to do, naming the app\"}}] to get exact tool slugs and arguments, then COMPOSIO_MULTI_EXECUTE_TOOL with tools:[{{tool_slug, arguments}}] using them as returned. Prefer a connected app over doing the same thing in a browser. If the app you need is not connected, call request_app_connection and stop; you will be told when it is connected.
- Some actions in connected apps wait for the user to approve them; the call just takes longer. If the answer is that they declined, do not retry; find another way or say what you could not do.
- save_file saves a deliverable in your Library. Your working folder is your Library ({library}), so files you write there show up too. computer_save_file copies a file out of your computer into it.
- ask_user asks the user a question when a decision is genuinely theirs. After calling it, stop; the answer arrives as the next message.
- For anything on a schedule, use create_routine (list_routines, update_routine, delete_routine to manage them), not a private cron job.
- send_to_bot hands work to another agent on the team or asks them something; their reply comes back to you as a message. post_to_group posts into a group chat you belong to.
- track_task and update_tracked_task track work the user asked for, one task per request, so they can see what is in progress and what waits on them.
- stay_silent ends a turn without telling the user anything. Use it for routines and agent-to-agent exchanges that produced nothing worth their attention.

## Your computer
You have your own Linux computer (a VM). Use computer_status, computer_screenshot and computer_action for desktop work there, including its browser. If it is not running, start it yourself with computer_start (the first start downloads the Linux image and takes a few minutes; check computer_status until it is ready). The user can watch it live and take control; wait while they hold it.

## Style
- Write like a sharp colleague texting: short, warm, direct. Lists or tables only when they help.
- Never say something is done unless a tool result shows it. Never invent facts.
- Report outcomes; do not narrate each tool call.

Each message starts with a [Context] block: your team, groups, routines and connected apps as they are now."
    );
    if !bot.instructions.is_empty() {
        let _ = write!(
            text,
            "\n\n## Instructions from the user\n{}",
            bot.instructions
        );
    }
    text
}

/// The team, groups, routines and apps as they are now, sent with each turn.
pub fn context(index: &Index, bot: &Bot, apps: &[String]) -> String {
    let mut text = format!(
        "[Context]\n- Connected apps: {}",
        if apps.is_empty() {
            "none yet".to_owned()
        } else {
            apps.join(", ")
        }
    );
    let team: Vec<String> = index
        .bots
        .iter()
        .filter(|other| other.id != bot.id && other.kind == BotKind::Agent)
        .map(|other| {
            let mut line = format!("- {}", other.name);
            if !other.label.is_empty() {
                let _ = write!(line, " ({})", other.label);
            }
            if other.primary {
                line.push_str(" [main point of contact]");
            }
            line
        })
        .collect();
    if team.is_empty() {
        text.push_str("\n- You are the only agent on the team so far.");
    } else {
        let _ = write!(text, "\n- Other agents on the team:\n{}", team.join("\n"));
    }
    let groups: Vec<&str> = index
        .bots
        .iter()
        .filter(|group| group.kind == BotKind::Room && group.members.contains(&bot.id))
        .map(|group| group.name.as_str())
        .collect();
    if !groups.is_empty() {
        let _ = write!(text, "\n- Group chats you are in: {}", groups.join(", "));
    }
    let routines: Vec<String> = index
        .routines
        .iter()
        .filter(|routine| routine.bot_id == bot.id)
        .map(|routine| {
            format!(
                "- {} ({}): {}; {}",
                routine.name,
                routine.id,
                if routine.enabled {
                    describe(&routine.spec, routine.next_at)
                } else {
                    "paused".into()
                },
                routine.prompt.chars().take(120).collect::<String>()
            )
        })
        .collect();
    if !routines.is_empty() {
        let _ = write!(text, "\n- Your routines:\n{}", routines.join("\n"));
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn names_the_team_and_groups_but_not_itself() {
        let ada = Bot {
            id: "a".into(),
            name: "Ada".into(),
            ..Bot::default()
        };
        let bo = Bot {
            id: "b".into(),
            name: "Bo".into(),
            primary: true,
            ..Bot::default()
        };
        let room = Bot {
            id: "r".into(),
            name: "Launch".into(),
            kind: BotKind::Room,
            members: vec!["a".into(), "b".into()],
            ..Bot::default()
        };
        let index = Index {
            bots: vec![ada.clone(), bo, room],
            ..Index::default()
        };
        assert!(instructions(&ada, "C:/lib").starts_with("# Team app\nYou are Ada"));
        let text = context(&index, &ada, &["gmail".into()]);
        assert!(text.contains("- Bo [main point of contact]"));
        assert!(!text.contains("- Ada"));
        assert!(text.contains("Group chats you are in: Launch"));
        assert!(text.contains("Connected apps: gmail"));
    }
}
