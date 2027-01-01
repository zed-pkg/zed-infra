INSERT INTO zed_mirror.packages(org,name,collision_key,description,created_at,updated_at)
VALUES ('demo','widget','widget','Résumé',2,3);
-- Reverse insertion order and exercise bigint precision and the D1 boolean mapping.
INSERT INTO zed_mirror.versions(org,name,version,sha256,size,repo_check,received_at,yanked)
VALUES ('demo','widget','1.1','bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',0,'operator',5,true),
       ('demo','widget','1.0','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',9007199254740993,'operator',4,false);
