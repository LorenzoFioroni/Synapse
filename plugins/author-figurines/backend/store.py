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
]
