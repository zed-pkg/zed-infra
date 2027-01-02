INSERT INTO orgs(slug,id,collision_key,created_at) VALUES ('demo','org-1','demo',1);
INSERT INTO packages(org,name,collision_key,description,created_at,updated_at)
VALUES ('demo','widget','widget','Résumé',2,3);
INSERT INTO versions(org,name,version,sha256,size,repo_check,received_at,yanked)
VALUES ('demo','widget','1.0','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',9007199254740993,'operator',4,0),
       ('demo','widget','1.1','bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',0,'operator',5,1);
