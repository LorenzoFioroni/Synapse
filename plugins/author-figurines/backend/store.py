"""The plugin's database (plugin-data/author-figurines/figurines.sqlite). Each entry brings the
schema one version up; only ever append."""

SCHEMA = [
    """
    CREATE TABLE authors (
        key TEXT PRIMARY KEY,            -- family|initial as grouped from the library (ranking.py)
        name TEXT NOT NULL,              -- the fullest form of the name in the library
        openalex TEXT,                   -- OpenAlex author id (A…)
        orcid TEXT,
        wikidata TEXT,                   -- Q… when found
        institution TEXT,
        inst_domain TEXT,                -- the institution's web domain, to rank search results
        personal REAL NOT NULL DEFAULT 0,
        citations INTEGER,               -- OpenAlex cited_by_count
        h_index INTEGER,
        score REAL NOT NULL DEFAULT 0,
        rank INTEGER,
        rarity TEXT,
        papers TEXT NOT NULL DEFAULT '[]',   -- JSON list of library item ids, best first
        status TEXT NOT NULL,            -- review | no_photo | confirmed | made | rejected
        picked_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
    );
    CREATE TABLE photos (
        id INTEGER PRIMARY KEY,
        author TEXT NOT NULL REFERENCES authors(key) ON DELETE CASCADE,
        source TEXT NOT NULL,            -- wikimedia | google | upload
        match TEXT NOT NULL DEFAULT '',  -- orcid | doi | search: how the person was found
        file TEXT NOT NULL,              -- name in the photos folder
        page_url TEXT NOT NULL DEFAULT '',
        image_url TEXT NOT NULL DEFAULT '',
        license TEXT NOT NULL DEFAULT '',
        license_url TEXT NOT NULL DEFAULT '',
        artist TEXT NOT NULL DEFAULT '',
        width INTEGER,
        height INTEGER,
        chosen INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX photos_author ON photos (author);
    CREATE TABLE runs (
        id INTEGER PRIMARY KEY,
        started_at TEXT NOT NULL,
        finished_at TEXT,
        picked TEXT NOT NULL DEFAULT '[]',   -- JSON list of author keys
        note TEXT NOT NULL DEFAULT ''
    );
    """,
    # the review and the portrait (portrait.py): the photo the user picked, cropped by the app to
    # the model's size (prepared/), and the figure made from it (figures/)
    """
    ALTER TABLE authors ADD COLUMN confirmed_at TEXT;
    ALTER TABLE authors ADD COLUMN made_at TEXT;
    ALTER TABLE authors ADD COLUMN seed INTEGER NOT NULL DEFAULT 1;
    ALTER TABLE authors ADD COLUMN figure TEXT;
    ALTER TABLE authors ADD COLUMN error TEXT NOT NULL DEFAULT '';
    ALTER TABLE authors ADD COLUMN notified INTEGER NOT NULL DEFAULT 0;  -- 1: asked to review, 2: told it is made
    """,
    # quests and milestones (achievements.py)
    """
    ALTER TABLE authors ADD COLUMN quest TEXT;               -- JSON: kind, goal, baseline
    ALTER TABLE authors ADD COLUMN quest_progress INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE authors ADD COLUMN unlocked_at TEXT;
    ALTER TABLE authors ADD COLUMN frame TEXT;               -- gold | holo, from milestone upgrades
    CREATE TABLE milestones (
        id TEXT PRIMARY KEY,
        earned_at TEXT NOT NULL,
        reward TEXT NOT NULL,            -- upgrade | extra
        used INTEGER NOT NULL DEFAULT 0, -- an upgrade given to a figurine, an extra author looked for
        notified INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE note_days (day TEXT PRIMARY KEY);   -- local dates on which the user saved a note
    """,
    # the locked figurine's silhouette, made from the figure the same night (silhouettes/)
    """
    ALTER TABLE authors ADD COLUMN silhouette TEXT;
    """,
    # silhouettes are now made from a green screen: the earlier ones (line drawings) are made again
    """
    UPDATE authors SET silhouette = NULL;
    """,
    # an extra author is given when its run succeeds, no longer when it is earned: one whose run
    # failed is looked for again
    """
    UPDATE milestones SET used = 0 WHERE reward = 'extra';
    """,
]
